use crate::desktop_prefs::resolve_config_dir;
use crate::sidecar::resolve_sidecar_path;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

pub const DEFAULT_CLI_LINK_PATH: &str = "/usr/local/bin/alibai";
pub const DEFAULT_GLOBAL_MANAGED_CLI_DIR: &str =
    "/Library/Application Support/dev.alibai.desktop/cli";
pub const CLI_LINK_PATH_ENV: &str = "ALIBAI_CLI_LINK_PATH";
pub const CLI_EXTRA_DIRS_ENV: &str = "ALIBAI_CLI_EXTRA_DIRS";
pub const CLI_MANAGED_DIR_ENV: &str = "ALIBAI_CLI_MANAGED_DIR";
#[cfg(any(test, feature = "qa-elevated-link-override"))]
pub const CLI_GLOBAL_MANAGED_DIR_ENV: &str = "ALIBAI_CLI_GLOBAL_MANAGED_DIR";
pub const MANAGED_CLI_CURRENT_NAME: &str = "current";
pub const MANAGED_CLI_VERSIONS_DIR: &str = "versions";
#[cfg(test)]
pub const MANAGED_CLI_STAGING_DIR: &str = "staging";
pub const MANAGED_CLI_STATE_FILE: &str = "state.json";
pub const MANAGED_CLI_VERSION_METADATA_FILE: &str = "metadata.json";
pub const MANAGED_CLI_RECEIPT_FILE: &str = "receipt.json";
pub const MANAGED_CLI_LOCK_FILE: &str = ".lock";
pub const MANAGED_CLI_PENDING_SWAP_FILE: &str = ".pending-swap.json";
pub const MAX_RECEIPT_FILE_BYTES: u64 = 64 * 1024;
pub const NPM_UNINSTALL_COMMAND: &str = "npm uninstall -g alibai";
const EXTRA_SEARCH_DIRS: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin"];
const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const CLI_INSTALL_RECEIPT_FILE: &str = "cli-install-receipt.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliInstallReceipt {
    pub link_path: String,
    pub target_path: String,
}

/// Journal written atomically inside `<user_managed_root>/.pending-swap.json` BEFORE calling
/// `renamex_np(tmp_link, dest_link, RENAME_SWAP)` so that if the process crashes immediately
/// after the swap (before post-swap verification/rollback/cleanup finishes), re-entry cleanly
/// recovers the leftover swapped entry without losing the original or raced-in external entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingExternalSwapJournal {
    pub dest_link: String,
    pub tmp_link: String,
    pub expected_dev: u64,
    pub expected_ino: u64,
    pub expected_raw_target: String,
    pub staged_dev: u64,
    pub staged_ino: u64,
    pub staged_target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev_current_target: Option<String>,
}

#[cfg(target_os = "macos")]
extern "C" {
    fn renamex_np(
        from: *const std::ffi::c_char,
        to: *const std::ffi::c_char,
        flags: std::ffi::c_uint,
    ) -> std::ffi::c_int;
}

/// Performs an atomic lossless filesystem swap (`renamex_np(..., RENAME_SWAP)` on macOS).
/// NEVER falls back to destructive plain `rename()`.
pub(crate) fn renamex_swap_atomic(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        const RENAME_SWAP: std::ffi::c_uint = 0x0000_0002;

        let from_c = CString::new(from.as_os_str().as_bytes()).map_err(|_| {
            std::io::Error::new(ErrorKind::InvalidInput, "Swap source path contains NUL byte")
        })?;
        let to_c = CString::new(to.as_os_str().as_bytes()).map_err(|_| {
            std::io::Error::new(
                ErrorKind::InvalidInput,
                "Swap destination path contains NUL byte",
            )
        })?;
        // SAFETY: `from_c` and `to_c` are valid NUL-terminated C strings.
        let rc = unsafe { renamex_np(from_c.as_ptr(), to_c.as_ptr(), RENAME_SWAP) };
        if rc == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (from, to);
        Err(std::io::Error::new(
            ErrorKind::Unsupported,
            "Atomic lossless symlink swap (RENAME_SWAP) is not supported on this platform",
        ))
    }
}

/// Immutable per-version metadata stored inside `versions/<version>/metadata.json`
/// BEFORE the single atomic `current` symlink publish flip.
/// Never mixes archive SHA-256 and executable SHA-256 and never stores placeholder zeros.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedCliVersionMetadata {
    pub version: String,
    pub archive_sha256: String,
    pub binary_sha256: String,
    pub installed_at: String,
}

#[cfg(unix)]
extern "C" {
    fn geteuid() -> u32;
}

#[cfg(unix)]
pub(crate) fn current_effective_uid() -> u32 {
    // SAFETY: `geteuid` has no preconditions and always succeeds.
    unsafe { geteuid() }
}

/// Validates path type (no symlinks, regular file only), POSIX ownership/permissions,
/// and macOS ACLs BEFORE reading a single byte, then opens strictly with
/// `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, re-verifies `fstat` regular file & `(dev, ino)`
/// identity, and reads bounded bytes (`<= max_bytes`).
///
/// Returns:
/// - `Ok(None)` if the file does not exist (`ENOENT`).
/// - `Ok(Some((bytes, dev, ino)))` if validated and read safely.
/// - `Err(reason)` if the file or its parent chain fails any type/ownership/mode/ACL/size check.
pub(crate) fn read_verified_regular_file_bytes(
    path: &Path,
    max_bytes: u64,
    global_policy: Option<&GlobalRootOwnershipPolicy>,
) -> Result<Option<(Vec<u8>, u64, u64)>, String> {
    use std::io::Read;

    if let Some(policy) = global_policy {
        let parent = path
            .parent()
            .ok_or_else(|| format!("File path has no parent directory: {}", path.display()))?;
        verify_global_dir_chain_safe(parent, policy)?;
    } else if let Some(parent) = path.parent() {
        if let Ok(pmeta) = fs::symlink_metadata(parent) {
            if pmeta.file_type().is_symlink() || !pmeta.is_dir() {
                return Err(format!(
                    "Refusing unsafe non-directory parent for {}: {}",
                    path.display(),
                    parent.display()
                ));
            }
        }
    }

    let lmeta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(format!(
                "Failed to inspect regular file {}: {err}",
                path.display()
            ));
        }
    };
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return Err(format!(
            "Refusing unsafe non-regular file path: {}",
            path.display()
        ));
    }
    if lmeta.len() > max_bytes {
        return Err(format!(
            "File {} exceeds maximum allowed size ({max_bytes} bytes).",
            path.display()
        ));
    }

    if let Some(policy) = global_policy {
        if path.starts_with(&policy.enforce_from_ancestor) {
            check_unix_root_owned_and_not_group_world_writable(path, &lmeta, policy, false)?;
        }
    } else {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let euid = current_effective_uid();
            if lmeta.uid() != euid {
                return Err(format!(
                    "Refusing file {} owned by uid {} (expected uid {euid}).",
                    path.display(),
                    lmeta.uid()
                ));
            }
            if lmeta.mode() & 0o022 != 0 {
                return Err(format!(
                    "Refusing group/world-writable file {} (mode {:o}).",
                    path.display(),
                    lmeta.mode() & 0o7777
                ));
            }
            let user_acl_policy = GlobalRootOwnershipPolicy {
                expected_uid: euid,
                enforce_from_ancestor: PathBuf::from("/"),
                chown_to_root: false,
            };
            verify_macos_acl_safe(path, &user_acl_policy)?;
        }
    }

    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        #[cfg(target_os = "macos")]
        {
            const O_NONBLOCK: std::ffi::c_int = 0x0004;
            const O_NOFOLLOW: std::ffi::c_int = 0x0100;
            opts.custom_flags(O_NOFOLLOW | O_NONBLOCK);
        }
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        {
            const O_NONBLOCK: std::ffi::c_int = 0x0800;
            const O_NOFOLLOW: std::ffi::c_int = 0x20000;
            opts.custom_flags(O_NOFOLLOW | O_NONBLOCK);
        }
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        {
            const O_NONBLOCK: std::ffi::c_int = 0x0800;
            const O_NOFOLLOW: std::ffi::c_int = 0x10000;
            opts.custom_flags(O_NOFOLLOW | O_NONBLOCK);
        }
    }

    let file = match opts.open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(format!(
                "Refusing unsafe or unreadable file {}: {err}",
                path.display()
            ));
        }
    };
    let fmeta = file.metadata().map_err(|err| {
        format!(
            "Failed to inspect opened file descriptor for {}: {err}",
            path.display()
        )
    })?;
    if !fmeta.is_file() {
        return Err(format!(
            "Refusing unsafe non-regular file descriptor for {}.",
            path.display()
        ));
    }
    if fmeta.len() > max_bytes {
        return Err(format!(
            "File {} exceeds maximum allowed size ({max_bytes} bytes).",
            path.display()
        ));
    }

    #[cfg(unix)]
    let (dev, ino) = {
        use std::os::unix::fs::MetadataExt;
        if fmeta.dev() != lmeta.dev() || fmeta.ino() != lmeta.ino() {
            return Err(format!(
                "File {} changed identity between pre-read validation and open.",
                path.display()
            ));
        }
        if let Some(policy) = global_policy {
            if path.starts_with(&policy.enforce_from_ancestor) {
                if fmeta.uid() != policy.expected_uid || (fmeta.mode() & 0o022 != 0) {
                    return Err(format!(
                        "Global CLI file {} changed ownership or permissions during open.",
                        path.display()
                    ));
                }
            }
        } else {
            let euid = current_effective_uid();
            if fmeta.uid() != euid || (fmeta.mode() & 0o022 != 0) {
                return Err(format!(
                    "File {} changed ownership or permissions during open.",
                    path.display()
                ));
            }
        }
        (fmeta.dev(), fmeta.ino())
    };
    #[cfg(not(unix))]
    let (dev, ino) = (0u64, 0u64);

    let mut bytes = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|err| format!("Failed reading {}: {err}", path.display()))?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!(
            "File {} exceeded maximum allowed size while reading.",
            path.display()
        ));
    }
    Ok(Some((bytes, dev, ino)))
}

pub(crate) fn cli_install_receipt_path() -> Option<PathBuf> {
    resolve_config_dir()
        .ok()
        .map(|dir| dir.join(CLI_INSTALL_RECEIPT_FILE))
}

pub(crate) fn load_cli_install_receipt_from_path_checked(
    path: &Path,
    global_policy: Option<&GlobalRootOwnershipPolicy>,
) -> Result<Option<CliInstallReceipt>, String> {
    let Some((bytes, _, _)) =
        read_verified_regular_file_bytes(path, MAX_RECEIPT_FILE_BYTES, global_policy)?
    else {
        return Ok(None);
    };
    let parsed: CliInstallReceipt = serde_json::from_slice(&bytes)
        .map_err(|err| format!("Malformed CLI install receipt {}: {err}", path.display()))?;
    Ok(Some(parsed))
}

pub(crate) fn load_cli_install_receipt_from_path(path: &Path) -> Option<CliInstallReceipt> {
    load_cli_install_receipt_from_path_checked(path, None)
        .ok()
        .flatten()
}

pub(crate) fn load_cli_install_receipt() -> Option<CliInstallReceipt> {
    let path = cli_install_receipt_path()?;
    load_cli_install_receipt_from_path(&path)
}

pub(crate) fn load_global_cli_install_receipt_with_policy(
    global_root: &Path,
    policy: &GlobalRootOwnershipPolicy,
) -> Result<Option<CliInstallReceipt>, String> {
    load_cli_install_receipt_from_path_checked(&managed_cli_receipt_path(global_root), Some(policy))
}

pub(crate) fn managed_cli_version_metadata_path(version_dir: &Path) -> PathBuf {
    version_dir.join(MANAGED_CLI_VERSION_METADATA_FILE)
}

pub(crate) fn load_managed_version_metadata(
    version_dir: &Path,
    global_policy: Option<&GlobalRootOwnershipPolicy>,
) -> Option<ManagedCliVersionMetadata> {
    let meta_path = managed_cli_version_metadata_path(version_dir);
    let (bytes, _, _) =
        read_verified_regular_file_bytes(&meta_path, MAX_RECEIPT_FILE_BYTES, global_policy)
            .ok()
            .flatten()?;
    let parsed: ManagedCliVersionMetadata = serde_json::from_slice(&bytes).ok()?;
    let is_valid_hex_sha = |s: &str| {
        s.len() == 64
            && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            && !s.bytes().all(|b| b == b'0')
    };
    if parsed.version.is_empty()
        || !is_valid_hex_sha(&parsed.archive_sha256)
        || !is_valid_hex_sha(&parsed.binary_sha256)
    {
        return None;
    }
    Some(parsed)
}

pub(crate) fn save_cli_install_receipt_to_path(
    path: &Path,
    link_path: &Path,
    target_path: &Path,
) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Receipt path has no parent directory: {}", path.display()))?;
    if !parent.exists() {
        fs::create_dir_all(parent).map_err(|err| {
            format!(
                "Failed to create receipt directory {}: {err}",
                parent.display()
            )
        })?;
    }
    let receipt = CliInstallReceipt {
        link_path: link_path.display().to_string(),
        target_path: target_path.display().to_string(),
    };
    let serialized = serde_json::to_string_pretty(&receipt)
        .map_err(|err| format!("Failed to serialize CLI install receipt: {err}"))?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(
        ".cli-install-receipt.tmp.{}.{nanos}",
        std::process::id()
    ));
    fs::write(&tmp, format!("{serialized}\n")).map_err(|err| {
        format!(
            "Failed to write temporary CLI install receipt {}: {err}",
            tmp.display()
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        format!(
            "Failed to finalize CLI install receipt {}: {err}",
            path.display()
        )
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallOutcome {
    Installed {
        link_path: PathBuf,
        target: PathBuf,
    },
    AlreadyInstalled {
        link_path: PathBuf,
    },
    ExistingCommandFound {
        existing_path: PathBuf,
        resolved_target: Option<PathBuf>,
    },
    PermissionDenied {
        link_path: PathBuf,
        target: PathBuf,
        manual_command: String,
    },
    SidecarMissing {
        reason: String,
    },
    Failed {
        message: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CliStatusKind {
    NotInstalled,
    InstalledBundled,
    InstalledStandalone,
    BrokenSymlink,
    ExistingNpm,
    ExistingOther,
    SidecarMissing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CliSourceKind {
    Bundled,
    Standalone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CliInstallScope {
    User,
    Global,
}

pub fn is_app_managed_status(status: CliStatusKind) -> bool {
    matches!(
        status,
        CliStatusKind::InstalledBundled | CliStatusKind::InstalledStandalone
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ExistingCliKind {
    Npm,
    Other,
    BrokenAppSymlink,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub status: CliStatusKind,
    pub link_path: String,
    pub target_path: Option<String>,
    pub bundled_path: Option<String>,
    pub bundled_version: Option<String>,
    pub active_version: Option<String>,
    pub cli_source: Option<CliSourceKind>,
    pub cli_scope: Option<CliInstallScope>,
    pub managed_cli_path: Option<String>,
    pub managed_cli_version: Option<String>,
    pub metadata_needs_recovery: bool,
    pub existing_path: Option<String>,
    pub existing_version: Option<String>,
    pub existing_kind: Option<ExistingCliKind>,
    pub shadowed_path: Option<String>,
    pub path_conflict: bool,
    pub can_replace_directly: bool,
    pub is_legacy_outdated: bool,
    pub requires_admin: bool,
    pub is_admin_user: bool,
    pub user_scope_available: bool,
    pub user_scope_link_path: Option<String>,
    pub manual_install_command: String,
    pub npm_uninstall_command: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CliActionOutcomeKind {
    Installed,
    AlreadyInstalled,
    Repaired,
    Switched,
    ExistingCommandFound,
    PathConflict,
    PermissionDenied,
    AuthCanceled,
    SidecarMissing,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ElevatedExecResult {
    Succeeded,
    Canceled,
    Failed(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliActionResult {
    pub outcome: CliActionOutcomeKind,
    pub status: CliStatus,
    pub manual_command: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CliCleanupItemReason {
    SeparateNpmCli,
    SeparateOtherCli,
    OwnershipUncertain,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliCleanupRemovedItem {
    pub path: String,
    pub target: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliCleanupSkippedItem {
    pub path: String,
    pub target: Option<String>,
    pub reason: CliCleanupItemReason,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliCleanupFailedItem {
    pub path: String,
    pub code: String,
    pub error: String,
    pub manual_command: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliUninstallResult {
    pub removed: Vec<CliCleanupRemovedItem>,
    pub skipped: Vec<CliCleanupSkippedItem>,
    pub failed: Vec<CliCleanupFailedItem>,
    pub already_absent: bool,
    pub status: CliStatus,
}

pub fn format_manual_uninstall_command(link_path: &Path) -> String {
    format!("sudo rm -f {}", shell_quote(link_path))
}

pub fn shell_quote(path: &Path) -> String {
    let raw = path.display().to_string();
    let escaped = raw.replace('\'', "'\\''");
    format!("'{escaped}'")
}

pub fn format_manual_install_command(link_path: &Path, target: &Path) -> String {
    format_manual_install_command_with_force(link_path, target, false)
}

pub fn format_manual_install_command_with_force(
    link_path: &Path,
    target: &Path,
    force: bool,
) -> String {
    let parent = link_path
        .parent()
        .unwrap_or_else(|| Path::new("/usr/local/bin"));
    let ln_flag = if force { "-sf" } else { "-s" };
    format!(
        "sudo mkdir -p {} && sudo ln {ln_flag} {} {}",
        shell_quote(parent),
        shell_quote(target),
        shell_quote(link_path),
    )
}

#[cfg(unix)]
extern "C" {
    fn access(path: *const std::ffi::c_char, amode: std::ffi::c_int) -> std::ffi::c_int;
}

#[cfg(unix)]
pub fn is_path_writable(dir: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    const W_OK: std::ffi::c_int = 2;

    let Some(existing) = dir.ancestors().find(|ancestor| ancestor.exists()) else {
        return false;
    };
    let Ok(c_path) = CString::new(existing.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `c_path` is a valid NUL-terminated C string for the duration of the syscall.
    unsafe { access(c_path.as_ptr(), W_OK) == 0 }
}

#[cfg(not(unix))]
pub fn is_path_writable(_dir: &Path) -> bool {
    true
}

pub fn target_link_requires_admin(target_link: &Path) -> bool {
    target_link
        .parent()
        .map(|parent| !is_path_writable(parent))
        .unwrap_or(true)
}

pub fn parse_admin_groups(groups_output: &str) -> bool {
    groups_output
        .split_whitespace()
        .any(|group| group == "admin")
}

#[cfg(target_os = "macos")]
pub fn current_user_is_admin() -> bool {
    Command::new("/usr/bin/id")
        .arg("-Gn")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| parse_admin_groups(&String::from_utf8_lossy(&out.stdout)))
        .unwrap_or(false)
}

#[cfg(not(target_os = "macos"))]
pub fn current_user_is_admin() -> bool {
    true
}

pub(crate) fn current_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

pub fn managed_cli_root_dir_from(
    env_override: Option<&str>,
    home: Option<&Path>,
    xdg_data_home: Option<&str>,
) -> Option<PathBuf> {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        let path = Path::new(trimmed);
        if !trimmed.is_empty() && path.is_absolute() {
            return Some(path.to_path_buf());
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = xdg_data_home;
        home.filter(|h| h.is_absolute()).map(|h| {
            h.join("Library")
                .join("Application Support")
                .join("dev.alibai.desktop")
                .join("cli")
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let base = xdg_data_home
            .map(str::trim)
            .filter(|v| !v.is_empty() && Path::new(v).is_absolute())
            .map(PathBuf::from)
            .or_else(|| {
                home.filter(|h| h.is_absolute())
                    .map(|h| h.join(".local").join("share"))
            })?;
        Some(base.join("dev.alibai.desktop").join("cli"))
    }
}

pub fn managed_cli_root_dir_for_home(home: Option<&Path>) -> Option<PathBuf> {
    let env_override = std::env::var(CLI_MANAGED_DIR_ENV).ok();
    let xdg_data_home = std::env::var("XDG_DATA_HOME").ok();
    managed_cli_root_dir_from(env_override.as_deref(), home, xdg_data_home.as_deref())
}

pub fn managed_cli_root_dir() -> Option<PathBuf> {
    let home = current_home_dir();
    managed_cli_root_dir_for_home(home.as_deref())
}

pub fn managed_cli_current_link(root: &Path) -> PathBuf {
    root.join(MANAGED_CLI_CURRENT_NAME)
}

pub fn managed_cli_versions_dir(root: &Path) -> PathBuf {
    root.join(MANAGED_CLI_VERSIONS_DIR)
}

#[cfg(test)]
pub fn managed_cli_staging_dir(root: &Path) -> PathBuf {
    root.join(MANAGED_CLI_STAGING_DIR)
}

pub fn managed_cli_state_path(root: &Path) -> PathBuf {
    root.join(MANAGED_CLI_STATE_FILE)
}

pub fn managed_cli_receipt_path(root: &Path) -> PathBuf {
    root.join(MANAGED_CLI_RECEIPT_FILE)
}

pub fn managed_cli_lock_path(root: &Path) -> PathBuf {
    root.join(MANAGED_CLI_LOCK_FILE)
}

pub(crate) fn managed_cli_pending_swap_path(root: &Path) -> PathBuf {
    root.join(MANAGED_CLI_PENDING_SWAP_FILE)
}

/// Returns `true` if `root` exists as a real directory and contains any entry other than the
/// preserved stable `.lock` file.
pub(crate) fn has_removable_managed_cli_entries(root: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(root) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return false;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return false;
    };
    entries
        .flatten()
        .any(|entry| entry.file_name().to_string_lossy() != MANAGED_CLI_LOCK_FILE)
}

/// Removes all standalone CLI files and subdirectories inside `root` while strictly preserving
/// `root` itself and `<root>/.lock` (exact same inode!) so concurrent lock holders and future
/// operations always serialize on the same lock inode.
/// Returns `Ok(true)` if at least one standalone CLI entry was removed, `Ok(false)` if only
/// `.lock` (or nothing) was present.
pub(crate) fn clear_managed_cli_contents_preserving_lock(root: &Path) -> std::io::Result<bool> {
    let meta = match fs::symlink_metadata(root) {
        Ok(m) => m,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err),
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(std::io::Error::new(
            ErrorKind::InvalidInput,
            format!("Refusing to clean non-directory managed CLI path: {}", root.display()),
        ));
    }
    if fs::symlink_metadata(managed_cli_pending_swap_path(root)).is_ok() {
        return Err(std::io::Error::other(format!(
            "Refusing to clean managed CLI directory {} while an unresolved {} journal exists",
            root.display(),
            MANAGED_CLI_PENDING_SWAP_FILE
        )));
    }

    let mut removed_any = false;
    for entry_res in fs::read_dir(root)? {
        let entry = entry_res?;
        if entry.file_name().to_string_lossy() == MANAGED_CLI_LOCK_FILE {
            continue;
        }
        let path = entry.path();
        let emeta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(err) if err.kind() == ErrorKind::NotFound => continue,
            Err(err) => return Err(err),
        };
        if !emeta.file_type().is_symlink() && emeta.is_dir() {
            fs::remove_dir_all(&path)?;
        } else {
            fs::remove_file(&path)?;
        }
        removed_any = true;
    }
    Ok(removed_any)
}

/// Structured scope lock acquisition failure distinguishing permission denial
/// (e.g. unprivileged access to a root-owned global directory) from unsafe lock/ACL/identity errors.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ScopeLockError {
    pub message: String,
    pub permission_denied: bool,
}

impl ScopeLockError {
    fn other(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            permission_denied: false,
        }
    }

    fn from_io(prefix: &str, err: std::io::Error) -> Self {
        Self {
            permission_denied: err.kind() == ErrorKind::PermissionDenied,
            message: format!("{prefix}: {err}"),
        }
    }
}

/// Cross-process exclusive advisory file lock (`flock`) scoped to a managed CLI directory.
/// Automatically released when dropped (or when the OS closes the descriptor on crash).
/// The lock file and its parent directory are NEVER deleted by uninstall/cleanup so every
/// concurrent and subsequent operation locks the exact same `(dev, ino)` inode.
/// Enforces identical POSIX ownership/permissions, macOS ACL, `O_NOFOLLOW` regular-file,
/// and post-`flock` `(dev, ino)` identity checks on every mutation path.
pub(crate) struct ScopeFileLock {
    #[cfg(unix)]
    file: fs::File,
}

#[cfg(unix)]
extern "C" {
    fn flock(fd: std::ffi::c_int, operation: std::ffi::c_int) -> std::ffi::c_int;
}

fn verify_lock_entry_posix_and_acl(
    path: &Path,
    meta: &fs::Metadata,
    global_policy: Option<&GlobalRootOwnershipPolicy>,
) -> Result<(), ScopeLockError> {
    if let Some(policy) = global_policy {
        if path.starts_with(&policy.enforce_from_ancestor) {
            check_unix_root_owned_and_not_group_world_writable(path, meta, policy, false)
                .map_err(ScopeLockError::other)?;
        }
    } else {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let euid = current_effective_uid();
            if meta.uid() != euid {
                return Err(ScopeLockError::other(format!(
                    "Refusing scope lock path {} owned by uid {} (expected uid {euid}).",
                    path.display(),
                    meta.uid()
                )));
            }
            if meta.mode() & 0o022 != 0 {
                return Err(ScopeLockError::other(format!(
                    "Refusing group/world-writable scope lock path {} (mode {:o}).",
                    path.display(),
                    meta.mode() & 0o7777
                )));
            }
            let user_acl_policy = GlobalRootOwnershipPolicy {
                expected_uid: euid,
                enforce_from_ancestor: PathBuf::from("/"),
                chown_to_root: false,
            };
            verify_macos_acl_safe(path, &user_acl_policy).map_err(ScopeLockError::other)?;
        }
    }
    Ok(())
}

impl ScopeFileLock {
    fn open_and_lock(
        managed_root: &Path,
        create_dir: bool,
        nonblocking: bool,
        global_policy: Option<&GlobalRootOwnershipPolicy>,
    ) -> Result<Option<Self>, ScopeLockError> {
        if let Some(policy) = global_policy {
            verify_global_dir_chain_safe(managed_root, policy).map_err(ScopeLockError::other)?;
        }

        if create_dir {
            match fs::symlink_metadata(managed_root) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        return Err(ScopeLockError::other(format!(
                            "Refusing unsafe managed CLI root for scope lock: {}",
                            managed_root.display()
                        )));
                    }
                    verify_lock_entry_posix_and_acl(managed_root, &meta, global_policy)?;
                }
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    fs::create_dir_all(managed_root).map_err(|create_err| {
                        ScopeLockError::from_io(
                            &format!(
                                "Failed to create managed CLI directory {} for scope lock",
                                managed_root.display()
                            ),
                            create_err,
                        )
                    })?;
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let mode = if global_policy.is_some() { 0o755 } else { 0o700 };
                        let _ = fs::set_permissions(managed_root, fs::Permissions::from_mode(mode));
                    }
                    let created_meta = fs::symlink_metadata(managed_root).map_err(|err| {
                        ScopeLockError::from_io(
                            &format!(
                                "Failed to inspect newly created managed CLI directory {}",
                                managed_root.display()
                            ),
                            err,
                        )
                    })?;
                    if created_meta.file_type().is_symlink() || !created_meta.is_dir() {
                        return Err(ScopeLockError::other(format!(
                            "Refusing unsafe managed CLI root for scope lock: {}",
                            managed_root.display()
                        )));
                    }
                    verify_lock_entry_posix_and_acl(managed_root, &created_meta, global_policy)?;
                }
                Err(err) => {
                    return Err(ScopeLockError::from_io(
                        &format!(
                            "Failed to inspect managed CLI directory {} for scope lock",
                            managed_root.display()
                        ),
                        err,
                    ));
                }
            }
        } else {
            let meta = match fs::symlink_metadata(managed_root) {
                Ok(m) => m,
                Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
                Err(err) => {
                    return Err(ScopeLockError::from_io(
                        &format!(
                            "Failed to inspect managed CLI directory {} for scope lock",
                            managed_root.display()
                        ),
                        err,
                    ));
                }
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(ScopeLockError::other(format!(
                    "Refusing unsafe managed CLI root for scope lock: {}",
                    managed_root.display()
                )));
            }
            verify_lock_entry_posix_and_acl(managed_root, &meta, global_policy)?;
        }

        let lock_path = managed_cli_lock_path(managed_root);
        let lock_existed = match fs::symlink_metadata(&lock_path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(ScopeLockError::other(format!(
                        "Refusing unsafe scope lock path (not a regular file): {}",
                        lock_path.display()
                    )));
                }
                verify_lock_entry_posix_and_acl(&lock_path, &meta, global_policy)?;
                true
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {
                if !create_dir {
                    return Ok(None);
                }
                false
            }
            Err(err) => {
                return Err(ScopeLockError::from_io(
                    &format!("Failed to inspect scope lock {}", lock_path.display()),
                    err,
                ));
            }
        };

        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
            use std::os::unix::io::AsRawFd;

            const LOCK_EX: std::ffi::c_int = 2;
            const LOCK_NB: std::ffi::c_int = 4;

            let mut opts = fs::OpenOptions::new();
            opts.read(true).write(true).create(create_dir).mode(0o600);
            #[cfg(target_os = "macos")]
            {
                const O_NOFOLLOW: std::ffi::c_int = 0x0100;
                opts.custom_flags(O_NOFOLLOW);
            }
            #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
            {
                const O_NOFOLLOW: std::ffi::c_int = 0x20000;
                opts.custom_flags(O_NOFOLLOW);
            }
            #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
            {
                const O_NOFOLLOW: std::ffi::c_int = 0x10000;
                opts.custom_flags(O_NOFOLLOW);
            }

            let file = match opts.open(&lock_path) {
                Ok(f) => f,
                Err(err) if !create_dir && err.kind() == ErrorKind::NotFound => return Ok(None),
                Err(err) => {
                    return Err(ScopeLockError::from_io(
                        &format!("Failed to open managed CLI scope lock {}", lock_path.display()),
                        err,
                    ));
                }
            };
            if !lock_existed {
                let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
            }
            let meta = file.metadata().map_err(|err| {
                ScopeLockError::from_io(
                    &format!(
                        "Failed to inspect managed CLI scope lock {}",
                        lock_path.display()
                    ),
                    err,
                )
            })?;
            if !meta.is_file() {
                return Err(ScopeLockError::other(format!(
                    "Managed CLI scope lock {} is not a regular file.",
                    lock_path.display()
                )));
            }
            verify_lock_entry_posix_and_acl(&lock_path, &meta, global_policy)?;

            let fd = file.as_raw_fd();
            let op = if nonblocking { LOCK_EX | LOCK_NB } else { LOCK_EX };
            loop {
                // SAFETY: `fd` is a valid open file descriptor owned by `file`.
                let rc = unsafe { flock(fd, op) };
                if rc == 0 {
                    break;
                }
                let err = std::io::Error::last_os_error();
                if err.kind() == ErrorKind::Interrupted {
                    continue;
                }
                if nonblocking && err.kind() == ErrorKind::WouldBlock {
                    return Ok(None);
                }
                return Err(ScopeLockError::from_io(
                    &format!(
                        "Failed to acquire managed CLI scope lock {}",
                        lock_path.display()
                    ),
                    err,
                ));
            }

            // Confirm the lock file inode, POSIX ownership/mode, AND macOS ACLs on disk
            // STILL match our locked descriptor after acquiring `flock`.
            let disk_meta = fs::symlink_metadata(&lock_path).map_err(|err| {
                ScopeLockError::from_io(
                    &format!(
                        "Managed CLI scope lock {} disappeared while acquiring lock",
                        lock_path.display()
                    ),
                    err,
                )
            })?;
            if disk_meta.file_type().is_symlink()
                || !disk_meta.is_file()
                || disk_meta.dev() != meta.dev()
                || disk_meta.ino() != meta.ino()
            {
                return Err(ScopeLockError::other(format!(
                    "Managed CLI scope lock {} inode changed while acquiring lock.",
                    lock_path.display()
                )));
            }
            verify_lock_entry_posix_and_acl(&lock_path, &disk_meta, global_policy)?;
            if let Some(policy) = global_policy {
                verify_global_dir_chain_safe(managed_root, policy)
                    .map_err(ScopeLockError::other)?;
            }

            Ok(Some(Self { file }))
        }
        #[cfg(not(unix))]
        {
            let _ = (lock_path, lock_existed, nonblocking);
            Ok(Some(Self {}))
        }
    }

    pub(crate) fn acquire_checked(
        managed_root: &Path,
        global_policy: Option<&GlobalRootOwnershipPolicy>,
    ) -> Result<Self, ScopeLockError> {
        Self::open_and_lock(managed_root, true, false, global_policy)?.ok_or_else(|| {
            ScopeLockError::other(format!(
                "Failed to acquire scope lock in {}",
                managed_root.display()
            ))
        })
    }

    pub(crate) fn acquire(managed_root: &Path) -> Result<Self, String> {
        Self::acquire_checked(managed_root, None).map_err(|err| err.message)
    }

    /// Acquires the scope lock ONLY if `managed_root` already exists and is writable,
    /// without blocking (returns `Ok(None)` if absent or currently held by another operation).
    pub(crate) fn try_acquire_existing(managed_root: &Path) -> Result<Option<Self>, String> {
        Self::open_and_lock(managed_root, false, true, None).map_err(|err| err.message)
    }
}

impl Drop for ScopeFileLock {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            const LOCK_UN: std::ffi::c_int = 8;
            // SAFETY: `self.file` is still open until after `drop` returns.
            unsafe {
                let _ = flock(self.file.as_raw_fd(), LOCK_UN);
            }
        }
    }
}

pub fn global_managed_cli_root_dir() -> PathBuf {
    #[cfg(any(test, feature = "qa-elevated-link-override"))]
    {
        if let Ok(raw) = std::env::var(CLI_GLOBAL_MANAGED_DIR_ENV) {
            let trimmed = raw.trim();
            let path = Path::new(trimmed);
            if !trimmed.is_empty() && path.is_absolute() {
                return path.to_path_buf();
            }
        }
    }
    PathBuf::from(DEFAULT_GLOBAL_MANAGED_CLI_DIR)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlobalRootOwnershipPolicy {
    pub expected_uid: u32,
    pub enforce_from_ancestor: PathBuf,
    pub chown_to_root: bool,
}

impl GlobalRootOwnershipPolicy {
    pub fn strict_root() -> Self {
        Self {
            expected_uid: 0,
            enforce_from_ancestor: PathBuf::from("/"),
            chown_to_root: true,
        }
    }

    #[cfg(test)]
    pub fn for_isolated_test(expected_uid: u32, sandbox_root: PathBuf) -> Self {
        Self {
            expected_uid,
            enforce_from_ancestor: sandbox_root,
            chown_to_root: false,
        }
    }
}

/// Validates and normalizes the root-owned global managed CLI directory path.
/// - In production builds (`allow_override_for_qa == false`), strictly restricted to
///   `DEFAULT_GLOBAL_MANAGED_CLI_DIR` (`/Library/Application Support/dev.alibai.desktop/cli`).
/// - In QA/test builds (`allow_override_for_qa == true`), also permits an isolated path
///   strictly under `/private/tmp/<subdir>/...` (normalizing macOS `/tmp/...` -> `/private/tmp/...`).
pub fn validate_global_managed_root_path_with_policy(
    root: &Path,
    allow_override_for_qa: bool,
) -> Result<PathBuf, String> {
    let strict = normalize_strict_absolute_path(root)?;
    let default_root = Path::new(DEFAULT_GLOBAL_MANAGED_CLI_DIR);
    if strict == default_root {
        return Ok(strict);
    }
    if !allow_override_for_qa {
        return Err(format!(
            "Global managed CLI directory is restricted to {DEFAULT_GLOBAL_MANAGED_CLI_DIR} (got {}).",
            strict.display()
        ));
    }
    let qa_path = if let Ok(rel) = strict.strip_prefix("/tmp") {
        Path::new("/private/tmp").join(rel)
    } else {
        strict
    };
    let rel_under_tmp = qa_path.strip_prefix("/private/tmp").map_err(|_| {
        format!(
            "QA global managed CLI directory only permits {DEFAULT_GLOBAL_MANAGED_CLI_DIR} or an isolated path under /private/tmp/ (got {}).",
            qa_path.display()
        )
    })?;
    if rel_under_tmp.components().count() < 2 {
        return Err(format!(
            "QA global managed CLI directory requires an isolated subdirectory under /private/tmp/ (got {}).",
            qa_path.display()
        ));
    }
    Ok(qa_path)
}

/// Fail-closed parser for `/bin/ls -ld -e -- <path>` output on macOS.
/// Rejects any non-root `allow` ACE granting write/delete/append/chown/security-mutation
/// permissions (strictly permits only read-only/inheritance tokens for non-root principals),
/// and fails closed on empty or unparseable output.
pub fn validate_macos_ls_acl_output(
    output: &str,
    expected_uid: u32,
    path: &Path,
) -> Result<(), String> {
    let lines: Vec<&str> = output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return Err(format!(
            "Failed to inspect macOS ACLs for {}: empty inspection output.",
            path.display()
        ));
    }

    for ace_line in &lines[1..] {
        let Some((idx_part, rest)) = ace_line.split_once(':') else {
            return Err(format!(
                "Unrecognized macOS ACL entry format on {}: '{}'",
                path.display(),
                ace_line
            ));
        };
        if idx_part.is_empty() || !idx_part.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!(
                "Unrecognized macOS ACL index on {}: '{}'",
                path.display(),
                ace_line
            ));
        }

        let mut tokens: Vec<&str> = rest.split_whitespace().collect();
        if tokens.len() < 3 {
            return Err(format!(
                "Unrecognized macOS ACL entry on {}: '{}'",
                path.display(),
                ace_line
            ));
        }
        let perms_token = tokens.pop().unwrap();
        let action = tokens.pop().unwrap();
        if action != "allow" && action != "deny" {
            return Err(format!(
                "Unrecognized macOS ACL action '{}' on {}.",
                action,
                path.display()
            ));
        }
        if action == "deny" {
            continue;
        }

        if tokens.last().copied() == Some("inherited") {
            tokens.pop();
        }
        let principal = tokens.join(" ");
        if principal.is_empty() {
            return Err(format!(
                "Missing macOS ACL principal on {}: '{}'",
                path.display(),
                ace_line
            ));
        }

        if expected_uid == 0 && principal == "user:root" {
            continue;
        }

        let perms: Vec<&str> = perms_token.split(',').collect();
        if perms.is_empty() {
            return Err(format!(
                "Empty macOS ACL permission list on {}: '{}'",
                path.display(),
                ace_line
            ));
        }
        for perm in perms {
            let is_safe_readonly = matches!(
                perm,
                "read"
                    | "list"
                    | "search"
                    | "execute"
                    | "readattr"
                    | "readextattr"
                    | "readsecurity"
                    | "file_inherit"
                    | "directory_inherit"
                    | "limit_inherit"
                    | "only_inherit"
            );
            if !is_safe_readonly {
                return Err(format!(
                    "Global CLI path {} has unsafe non-root macOS ACL ({principal} allow {perms_token}).",
                    path.display()
                ));
            }
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn verify_macos_acl_safe(
    path: &Path,
    policy: &GlobalRootOwnershipPolicy,
) -> Result<(), String> {
    let output = Command::new("/bin/ls")
        .args(["-ld", "-e", "--"])
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|err| {
            format!(
                "Failed to execute macOS ACL inspection for {}: {err}",
                path.display()
            )
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Failed to inspect macOS ACLs for {}: {}",
            path.display(),
            stderr.trim()
        ));
    }
    let stdout = String::from_utf8(output.stdout).map_err(|_| {
        format!(
            "macOS ACL inspection output for {} was not valid UTF-8.",
            path.display()
        )
    })?;
    validate_macos_ls_acl_output(&stdout, policy.expected_uid, path)
}

#[cfg(not(target_os = "macos"))]
pub fn verify_macos_acl_safe(
    _path: &Path,
    _policy: &GlobalRootOwnershipPolicy,
) -> Result<(), String> {
    Ok(())
}

fn check_unix_root_owned_and_not_group_world_writable(
    path: &Path,
    meta: &fs::Metadata,
    policy: &GlobalRootOwnershipPolicy,
    is_symlink_ok: bool,
) -> Result<(), String> {
    if !is_symlink_ok && meta.file_type().is_symlink() {
        return Err(format!(
            "Refusing global CLI path through symlinked component: {}",
            path.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != policy.expected_uid {
            return Err(format!(
                "Global CLI path {} is owned by uid {} (expected root uid {}).",
                path.display(),
                meta.uid(),
                policy.expected_uid
            ));
        }
        if !meta.file_type().is_symlink() && (meta.mode() & 0o022 != 0) {
            return Err(format!(
                "Global CLI path {} has unsafe group/world-writable mode {:o}.",
                path.display(),
                meta.mode() & 0o7777
            ));
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (path, meta, policy);
    }
    verify_macos_acl_safe(path, policy)?;
    Ok(())
}

/// Verifies that `dir` and EVERY existing ancestor directory (starting from `/` in production)
/// are real non-symlink directories owned by `policy.expected_uid`, non-group/world-writable,
/// and free of non-root write/delete/mutation macOS ACLs.
fn verify_global_dir_chain_safe(
    dir: &Path,
    policy: &GlobalRootOwnershipPolicy,
) -> Result<(), String> {
    let strict = normalize_strict_absolute_path(dir)?;
    let mut prefixes = Vec::new();
    prefixes.push(PathBuf::from("/"));
    prefixes.extend(collect_parent_prefixes(&strict));

    for prefix in prefixes {
        match fs::symlink_metadata(&prefix) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "Refusing global CLI path through symlinked directory: {}",
                        prefix.display()
                    ));
                }
                if !meta.is_dir() {
                    return Err(format!(
                        "Global CLI path component is not a directory: {}",
                        prefix.display()
                    ));
                }
                if prefix.starts_with(&policy.enforce_from_ancestor) {
                    check_unix_root_owned_and_not_group_world_writable(
                        &prefix, &meta, policy, false,
                    )?;
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => break,
            Err(err) => {
                return Err(format!(
                    "Failed to inspect global CLI directory ancestor {}: {err}",
                    prefix.display()
                ));
            }
        }
    }
    Ok(())
}

/// Verifies that `root` and EVERY existing ancestor directory (starting from `/` in production)
/// are real non-symlink directories owned by `policy.expected_uid`, non-group/world-writable,
/// and free of unsafe macOS ACLs.
pub fn verify_global_managed_root_safe(
    root: &Path,
    policy: &GlobalRootOwnershipPolicy,
) -> Result<(), String> {
    verify_global_dir_chain_safe(root, policy)
}

/// Verifies EVERY existing ancestor directory of the external global CLI slot (`link_path`),
/// plus `link_path` itself when present, for POSIX ownership/permissions and macOS ACLs.
pub fn verify_global_link_path_safe(
    link_path: &Path,
    policy: &GlobalRootOwnershipPolicy,
) -> Result<(), String> {
    let strict = normalize_strict_absolute_path(link_path)?;
    let parent = strict
        .parent()
        .ok_or_else(|| "Global CLI link path has no parent directory.".to_owned())?;
    verify_global_dir_chain_safe(parent, policy)?;

    match fs::symlink_metadata(&strict) {
        Ok(meta) => {
            if strict.starts_with(&policy.enforce_from_ancestor) {
                check_unix_root_owned_and_not_group_world_writable(&strict, &meta, policy, true)?;
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => {
            return Err(format!(
                "Failed to inspect global CLI link {}: {err}",
                strict.display()
            ));
        }
    }
    Ok(())
}

/// Verifies the full global managed directory ancestor chain AND every existing managed child
/// (`versions`, `current`, `.lock`, `state.json`, `receipt.json`, and optional `versions/<ver>`)
/// for POSIX ownership/mode and macOS ACL safety BEFORE any directory creation or mutation.
pub fn verify_global_managed_tree_safe(
    root: &Path,
    version_dir_name: Option<&str>,
    policy: &GlobalRootOwnershipPolicy,
) -> Result<(), String> {
    verify_global_managed_root_safe(root, policy)?;
    let strict = normalize_strict_absolute_path(root)?;
    if fs::symlink_metadata(&strict).is_err() {
        return Ok(());
    }

    let versions_dir = managed_cli_versions_dir(&strict);
    if let Ok(meta) = fs::symlink_metadata(&versions_dir) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!(
                "Global CLI versions path is not a real directory: {}",
                versions_dir.display()
            ));
        }
        if versions_dir.starts_with(&policy.enforce_from_ancestor) {
            check_unix_root_owned_and_not_group_world_writable(&versions_dir, &meta, policy, false)?;
        }
    }

    let current_link = managed_cli_current_link(&strict);
    if let Ok(meta) = fs::symlink_metadata(&current_link) {
        if !meta.file_type().is_symlink() {
            return Err(format!(
                "Global CLI current pointer is not a symlink: {}",
                current_link.display()
            ));
        }
        if current_link.starts_with(&policy.enforce_from_ancestor) {
            check_unix_root_owned_and_not_group_world_writable(&current_link, &meta, policy, true)?;
        }
    }

    let lock_path = managed_cli_lock_path(&strict);
    if let Ok(meta) = fs::symlink_metadata(&lock_path) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(format!(
                "Global CLI scope lock path is not a regular file: {}",
                lock_path.display()
            ));
        }
        if lock_path.starts_with(&policy.enforce_from_ancestor) {
            check_unix_root_owned_and_not_group_world_writable(&lock_path, &meta, policy, false)?;
        }
    }

    for meta_file in [
        managed_cli_state_path(&strict),
        managed_cli_receipt_path(&strict),
    ] {
        if let Ok(meta) = fs::symlink_metadata(&meta_file) {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!(
                    "Refusing unsafe metadata file path: {}",
                    meta_file.display()
                ));
            }
            if meta_file.starts_with(&policy.enforce_from_ancestor) {
                check_unix_root_owned_and_not_group_world_writable(&meta_file, &meta, policy, false)?;
            }
        }
    }

    if let Some(ver) = version_dir_name {
        let ver_dir = versions_dir.join(ver);
        if let Ok(meta) = fs::symlink_metadata(&ver_dir) {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(format!(
                    "Global CLI version path is not a real directory: {}",
                    ver_dir.display()
                ));
            }
            if ver_dir.starts_with(&policy.enforce_from_ancestor) {
                check_unix_root_owned_and_not_group_world_writable(&ver_dir, &meta, policy, false)?;
            }
        }
    }

    Ok(())
}

/// Classifies whether an external `alibai` link path belongs to Global scope (root/admin-managed)
/// or User scope (user-writable home directory).
/// Global `/usr/local/bin/alibai` ALWAYS classifies as `CliInstallScope::Global` so it can NEVER
/// be linked to a user-writable `~/Library/Application Support/...` path.
pub fn classify_cli_link_scope(
    link_path: &Path,
    home: Option<&Path>,
    global_managed_root: Option<&Path>,
) -> CliInstallScope {
    if paths_refer_to_same_slot(link_path, Path::new(DEFAULT_CLI_LINK_PATH)) {
        return CliInstallScope::Global;
    }
    if let Some(gr) = global_managed_root {
        if fs::read_link(link_path)
            .ok()
            .is_some_and(|raw| raw == managed_cli_current_link(gr) || raw.starts_with(gr))
        {
            return CliInstallScope::Global;
        }
    }
    if let Some(h) = home {
        if link_path.starts_with(h) {
            return CliInstallScope::User;
        }
    }
    if target_link_requires_admin(link_path) {
        return CliInstallScope::Global;
    }
    for sys_prefix in ["/usr/", "/opt/", "/Library/", "/bin/", "/sbin/"] {
        if link_path.to_string_lossy().starts_with(sys_prefix) {
            return CliInstallScope::Global;
        }
    }
    CliInstallScope::User
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ValidatedManagedCli {
    pub current_link: PathBuf,
    pub canonical_bin: PathBuf,
    pub version: Option<String>,
}

/// Validates a user-scope app-managed standalone CLI installation under `managed_root`.
/// Strictly requires:
/// - `managed_root` is a real directory (never a symlink)
/// - `managed_root/current` is a symlink resolving to a regular executable file
///   strictly inside `managed_root/versions/<version>/bin/alibai`
/// - When `probe_versions` is true, `<bin> --version` succeeds and returns valid semver.
pub(crate) fn validate_managed_cli(
    managed_root: Option<&Path>,
    probe_versions: bool,
) -> Option<ValidatedManagedCli> {
    let root = managed_root?;
    let root_meta = fs::symlink_metadata(root).ok()?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return None;
    }

    let current_link = managed_cli_current_link(root);
    let current_meta = fs::symlink_metadata(&current_link).ok()?;
    if !current_meta.file_type().is_symlink() {
        return None;
    }

    let versions_dir = managed_cli_versions_dir(root);
    let versions_meta = fs::symlink_metadata(&versions_dir).ok()?;
    if versions_meta.file_type().is_symlink() || !versions_meta.is_dir() {
        return None;
    }
    let versions_canon = fs::canonicalize(&versions_dir).ok()?;

    let canonical_bin = fs::canonicalize(&current_link).ok()?;
    if !canonical_bin.is_file() || !is_executable_file(&canonical_bin) {
        return None;
    }

    // Strict containment: canonical_bin MUST be `<versions_canon>/<version>/bin/alibai`.
    let rel = canonical_bin.strip_prefix(&versions_canon).ok()?;
    let mut comps = rel.components();
    let version_comp = match comps.next()? {
        std::path::Component::Normal(v) => v.to_str()?,
        _ => return None,
    };
    let bin_comp = match comps.next()? {
        std::path::Component::Normal(b) => b.to_str()?,
        _ => return None,
    };
    let exe_comp = match comps.next()? {
        std::path::Component::Normal(e) => e.to_str()?,
        _ => return None,
    };
    if comps.next().is_some() || version_comp.is_empty() || bin_comp != "bin" || exe_comp != "alibai"
    {
        return None;
    }

    let version = if probe_versions {
        Some(probe_cli_version(&canonical_bin)?)
    } else {
        None
    };

    Some(ValidatedManagedCli {
        current_link,
        canonical_bin,
        version,
    })
}

/// Validates a global root-owned standalone CLI installation under `global_root`.
/// Enforces EVERY ancestor directory, `global_root`, `versions`, `versions/<ver>`,
/// `versions/<ver>/bin`, `versions/<ver>/bin/alibai`, and `current` symlink are owned by
/// `policy.expected_uid` (root in production), non-symlink (except `current`), and
/// non-group/world-writable (`mode & 0o022 == 0`).
pub(crate) fn validate_global_managed_cli(
    global_root: Option<&Path>,
    policy: &GlobalRootOwnershipPolicy,
    probe_versions: bool,
) -> Option<ValidatedManagedCli> {
    let root = global_root?;
    verify_global_managed_root_safe(root, policy).ok()?;
    let root_meta = fs::symlink_metadata(root).ok()?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return None;
    }

    let current_link = managed_cli_current_link(root);
    let current_meta = fs::symlink_metadata(&current_link).ok()?;
    if !current_meta.file_type().is_symlink() {
        return None;
    }
    check_unix_root_owned_and_not_group_world_writable(&current_link, &current_meta, policy, true)
        .ok()?;

    let versions_dir = managed_cli_versions_dir(root);
    let versions_meta = fs::symlink_metadata(&versions_dir).ok()?;
    if versions_meta.file_type().is_symlink() || !versions_meta.is_dir() {
        return None;
    }
    check_unix_root_owned_and_not_group_world_writable(
        &versions_dir,
        &versions_meta,
        policy,
        false,
    )
    .ok()?;
    let versions_canon = fs::canonicalize(&versions_dir).ok()?;

    let canonical_bin = fs::canonicalize(&current_link).ok()?;
    if !canonical_bin.is_file() || !is_executable_file(&canonical_bin) {
        return None;
    }

    let rel = canonical_bin.strip_prefix(&versions_canon).ok()?;
    let mut comps = rel.components();
    let version_comp = match comps.next()? {
        std::path::Component::Normal(v) => v.to_str()?,
        _ => return None,
    };
    let bin_comp = match comps.next()? {
        std::path::Component::Normal(b) => b.to_str()?,
        _ => return None,
    };
    let exe_comp = match comps.next()? {
        std::path::Component::Normal(e) => e.to_str()?,
        _ => return None,
    };
    if comps.next().is_some() || version_comp.is_empty() || bin_comp != "bin" || exe_comp != "alibai"
    {
        return None;
    }

    let version_dir = versions_dir.join(version_comp);
    let bin_dir = version_dir.join("bin");
    let exe_path = bin_dir.join("alibai");
    for dir_path in [&version_dir, &bin_dir] {
        let meta = fs::symlink_metadata(dir_path).ok()?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return None;
        }
        check_unix_root_owned_and_not_group_world_writable(dir_path, &meta, policy, false).ok()?;
    }
    let exe_meta = fs::symlink_metadata(&exe_path).ok()?;
    if exe_meta.file_type().is_symlink() || !exe_meta.is_file() {
        return None;
    }
    check_unix_root_owned_and_not_group_world_writable(&exe_path, &exe_meta, policy, false).ok()?;

    let version_meta_path = managed_cli_version_metadata_path(&version_dir);
    if let Ok(vmeta) = fs::symlink_metadata(&version_meta_path) {
        if vmeta.file_type().is_symlink() || !vmeta.is_file() {
            return None;
        }
        check_unix_root_owned_and_not_group_world_writable(&version_meta_path, &vmeta, policy, false)
            .ok()?;
    }

    let version = if probe_versions {
        Some(probe_cli_version(&canonical_bin)?)
    } else {
        None
    };

    Some(ValidatedManagedCli {
        current_link,
        canonical_bin,
        version,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PendingSwapRecoveryOutcome {
    None,
    Resolved,
    Unresolved {
        protected_tmp_path: Option<PathBuf>,
        reason: String,
    },
}

/// Recovers any leftover post-swap external temp entry recorded in `<managed_root>/.pending-swap.json`
/// while holding the exclusive user-scope `ScopeFileLock`.
/// - If crash happened before swap: unlinks our unused staged `tmp_link` and clears the journal.
/// - If crash happened after a legitimate swap: unlinks the old bundled symlink now sitting at
///   `tmp_link` and clears the journal so post-flip metadata reconciliation can proceed.
/// - If crash happened after swapping a raced-in third-party entry into `tmp_link` (before
///   rollback): atomically swaps the third-party entry BACK to `dest_link` ONLY when `dest_link`
///   still positively matches our staged `(dev, ino, target)`, verifies the post-swap `tmp_link`
///   identity before unlinking, and clears the journal — losing zero bytes!
/// - If recovery fails or destination identity cannot be proven, preserves BOTH `.pending-swap.json`
///   and `tmp_link` completely untouched and returns `PendingSwapRecoveryOutcome::Unresolved`.
pub(crate) fn recover_pending_external_swap_locked(managed_root: &Path) -> PendingSwapRecoveryOutcome {
    let journal_path = managed_cli_pending_swap_path(managed_root);
    let journal: PendingExternalSwapJournal =
        match read_verified_regular_file_bytes(&journal_path, MAX_RECEIPT_FILE_BYTES, None) {
            Ok(Some((bytes, _, _))) => match serde_json::from_slice(&bytes) {
                Ok(parsed) => parsed,
                Err(err) => {
                    return PendingSwapRecoveryOutcome::Unresolved {
                        protected_tmp_path: None,
                        reason: format!(
                            "Failed to parse pending swap journal {}: {err}",
                            journal_path.display()
                        ),
                    };
                }
            },
            Ok(None) => return PendingSwapRecoveryOutcome::None,
            Err(reason) => {
                return PendingSwapRecoveryOutcome::Unresolved {
                    protected_tmp_path: None,
                    reason,
                };
            }
        };

    let dest_link = PathBuf::from(&journal.dest_link);
    let tmp_link = PathBuf::from(&journal.tmp_link);
    let staged_target = PathBuf::from(&journal.staged_target);
    let expected_raw_target = PathBuf::from(&journal.expected_raw_target);

    // Strictly validate that `tmp_link` is a sibling temp file of `dest_link` created by us.
    let valid_tmp_location = dest_link.is_absolute()
        && tmp_link.is_absolute()
        && dest_link.parent().is_some()
        && dest_link.parent() == tmp_link.parent()
        && tmp_link
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with(".alibai-link-tmp-") || n.starts_with(".current-tmp-"));
    if !valid_tmp_location {
        return PendingSwapRecoveryOutcome::Unresolved {
            protected_tmp_path: None,
            reason: format!(
                "Pending swap journal {} references unexpected temp location {}; preserving untouched.",
                journal_path.display(),
                tmp_link.display()
            ),
        };
    }

    let tmp_meta = match fs::symlink_metadata(&tmp_link) {
        Ok(m) => m,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            let _ = fs::remove_file(&journal_path);
            return PendingSwapRecoveryOutcome::Resolved;
        }
        Err(err) => {
            return PendingSwapRecoveryOutcome::Unresolved {
                protected_tmp_path: Some(tmp_link),
                reason: format!("Failed to inspect pending swap entry: {err}"),
            };
        }
    };

    #[cfg(unix)]
    let (tmp_dev, tmp_ino) = {
        use std::os::unix::fs::MetadataExt;
        (tmp_meta.dev(), tmp_meta.ino())
    };
    #[cfg(not(unix))]
    let (tmp_dev, tmp_ino) = (0u64, 0u64);

    let tmp_is_symlink = tmp_meta.file_type().is_symlink();
    let tmp_raw = if tmp_is_symlink {
        fs::read_link(&tmp_link).ok()
    } else {
        None
    };

    // Case 1: Crash happened BEFORE `renamex_np` ran (`tmp_link` is still our staged symlink).
    if tmp_is_symlink
        && tmp_dev == journal.staged_dev
        && tmp_ino == journal.staged_ino
        && tmp_raw.as_deref() == Some(staged_target.as_path())
    {
        let _ = fs::remove_file(&tmp_link);
        let _ = fs::remove_file(&journal_path);
        return PendingSwapRecoveryOutcome::Resolved;
    }

    // Case 2: Crash happened AFTER a legitimate swap (`tmp_link` holds the exact expected old link).
    if tmp_is_symlink
        && tmp_dev == journal.expected_dev
        && tmp_ino == journal.expected_ino
        && tmp_raw.as_deref() == Some(expected_raw_target.as_path())
    {
        let _ = fs::remove_file(&tmp_link);
        let _ = fs::remove_file(&journal_path);
        return PendingSwapRecoveryOutcome::Resolved;
    }

    // Case 3: Crash happened AFTER a raced-in entry was swapped into `tmp_link`!
    // Restore the third-party entry atomically back to `dest_link` ONLY while `dest_link`
    // positively matches our staged `(dev, ino, target)` identity!
    let dest_still_ours = match fs::symlink_metadata(&dest_link) {
        Ok(dm) if dm.file_type().is_symlink() => {
            #[cfg(unix)]
            let id_matches = {
                use std::os::unix::fs::MetadataExt;
                dm.dev() == journal.staged_dev && dm.ino() == journal.staged_ino
            };
            #[cfg(not(unix))]
            let id_matches = true;
            id_matches && fs::read_link(&dest_link).ok().as_deref() == Some(staged_target.as_path())
        }
        _ => false,
    };

    if dest_still_ours && renamex_swap_atomic(&tmp_link, &dest_link).is_ok() {
        // Now `tmp_link` should hold our staged symlink; positively verify BEFORE removing
        // either `tmp_link` or the journal!
        let swapped_back_staged = fs::symlink_metadata(&tmp_link)
            .map(|after_meta| {
                #[cfg(unix)]
                let id_ok = {
                    use std::os::unix::fs::MetadataExt;
                    after_meta.file_type().is_symlink()
                        && after_meta.dev() == journal.staged_dev
                        && after_meta.ino() == journal.staged_ino
                };
                #[cfg(not(unix))]
                let id_ok = after_meta.file_type().is_symlink();
                id_ok
                    && fs::read_link(&tmp_link).ok().as_deref() == Some(staged_target.as_path())
            })
            .unwrap_or(false);
        if swapped_back_staged {
            let _ = fs::remove_file(&tmp_link);
            let managed_current = managed_cli_current_link(managed_root);
            // ONLY restore `prev_current_target` when `dest_link` was the external link (never
            // overwrite `managed_current` after swapping a raced-in entry back into `managed_current`!).
            if dest_link != managed_current {
                if let Some(ref prev) = journal.prev_current_target {
                    let _ = replace_symlink_atomic(Path::new(prev), &managed_current);
                } else if staged_target == managed_current {
                    let _ = fs::remove_file(&managed_current);
                }
            }
            let _ = fs::remove_file(&journal_path);
            return PendingSwapRecoveryOutcome::Resolved;
        }
    }

    PendingSwapRecoveryOutcome::Unresolved {
        protected_tmp_path: Some(tmp_link),
        reason: format!(
            "Pending swap journal {} could not be safely resolved (dest {} identity changed or atomic swap failed); preserving journal and {} untouched.",
            journal_path.display(),
            dest_link.display(),
            journal.tmp_link
        ),
    }
}

/// Finds the active user-scope external `alibai` symlink that is actually published to
/// `<managed_root>/current` (and resolves to its validated executable).
pub(crate) fn find_published_user_standalone_link(
    managed_root: &Path,
    target_link: &Path,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    global_managed_root: Option<&Path>,
) -> Option<PathBuf> {
    let validated = validate_managed_cli(Some(managed_root), false)?;
    let check_link = |candidate: &Path| -> Option<PathBuf> {
        if fs::symlink_metadata(candidate).is_err() {
            return None;
        }
        if classify_cli_link_scope(candidate, home, global_managed_root) != CliInstallScope::User {
            return None;
        }
        if fs::read_link(candidate).ok().as_deref() == Some(validated.current_link.as_path())
            && points_to_canonical_target(candidate, &validated.canonical_bin)
        {
            return Some(candidate.to_path_buf());
        }
        None
    };

    for dir in collect_search_dirs_with_extra(path_dirs, extra_dirs) {
        let candidate = dir.join("alibai");
        if let Some(found) = check_link(&candidate) {
            return Some(found);
        }
    }
    check_link(target_link)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReconcileStateMirror {
    version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    binary_sha256: Option<String>,
    updated_at: String,
}

fn load_live_version_dir_and_metadata(
    managed_root: &Path,
    validated: &ValidatedManagedCli,
    global_policy: Option<&GlobalRootOwnershipPolicy>,
) -> Option<(String, Option<ManagedCliVersionMetadata>)> {
    let versions_dir = managed_cli_versions_dir(managed_root);
    let vc = fs::canonicalize(&versions_dir).ok()?;
    let rel = fs::canonicalize(&validated.canonical_bin).ok()?;
    let stripped = rel.strip_prefix(&vc).ok()?;
    let std::path::Component::Normal(live_ver_os) = stripped.components().next()? else {
        return None;
    };
    let live_ver = live_ver_os.to_string_lossy().into_owned();
    let live_version_dir = versions_dir.join(&live_ver);
    let immutable_meta = load_managed_version_metadata(&live_version_dir, global_policy)
        .filter(|m| m.version == live_ver);
    Some((live_ver, immutable_meta))
}

/// Pure read-only check: returns `true` when an active published standalone CLI (whose external
/// `active_link` resolves to `<managed_root>/current` -> `versions/<live_ver>/bin/alibai` with
/// valid immutable `metadata.json`) has missing or stale `state.json` OR `receipt.json`.
pub(crate) fn managed_metadata_needs_recovery(
    managed_root: &Path,
    active_link: &Path,
    receipt_path: Option<&Path>,
    global_policy: Option<&GlobalRootOwnershipPolicy>,
) -> bool {
    let validated = match global_policy {
        Some(policy) => validate_global_managed_cli(Some(managed_root), policy, false),
        None => validate_managed_cli(Some(managed_root), false),
    };
    let Some(validated) = validated else {
        return false;
    };
    if fs::read_link(active_link).ok().as_deref() != Some(validated.current_link.as_path())
        || !points_to_canonical_target(active_link, &validated.canonical_bin)
    {
        return false;
    }
    let Some((_, Some(meta))) =
        load_live_version_dir_and_metadata(managed_root, &validated, global_policy)
    else {
        return false;
    };

    let state_path = managed_cli_state_path(managed_root);
    let state_matches =
        read_verified_regular_file_bytes(&state_path, MAX_RECEIPT_FILE_BYTES, global_policy)
            .ok()
            .flatten()
            .and_then(|(bytes, _, _)| serde_json::from_slice::<ReconcileStateMirror>(&bytes).ok())
            .is_some_and(|st| {
                st.version == meta.version
                    && st.sha256.as_deref() == Some(meta.archive_sha256.as_str())
                    && st.binary_sha256.as_deref() == Some(meta.binary_sha256.as_str())
            });
    if !state_matches {
        return true;
    }

    if let Some(rpath) = receipt_path {
        let receipt_matches = load_cli_install_receipt_from_path_checked(rpath, global_policy)
            .ok()
            .flatten()
            .is_some_and(|rec| {
                paths_refer_to_same_slot(Path::new(&rec.link_path), active_link)
                    && Path::new(&rec.target_path) == validated.current_link.as_path()
            });
        if !receipt_matches {
            return true;
        }
    }

    false
}

pub(crate) fn global_managed_metadata_needs_recovery(
    global_root: &Path,
    active_link: &Path,
    policy: &GlobalRootOwnershipPolicy,
) -> bool {
    let receipt_path = managed_cli_receipt_path(global_root);
    managed_metadata_needs_recovery(global_root, active_link, Some(&receipt_path), Some(policy))
}

pub(crate) fn user_managed_metadata_needs_recovery(
    user_managed_root: &Path,
    active_link: &Path,
    user_receipt_path: Option<&Path>,
) -> bool {
    managed_metadata_needs_recovery(user_managed_root, active_link, user_receipt_path, None)
}

/// Returns `true` if `<managed_root>/versions` contains at least one valid version directory
/// with an executable `bin/alibai`.
pub(crate) fn managed_root_has_valid_version(managed_root: &Path) -> bool {
    let versions_dir = managed_cli_versions_dir(managed_root);
    let Ok(entries) = fs::read_dir(&versions_dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if !meta.file_type().is_symlink() && meta.is_dir() {
                let bin = path.join("bin").join("alibai");
                if let Ok(bmeta) = fs::symlink_metadata(&bin) {
                    if !bmeta.file_type().is_symlink() && bmeta.is_file() && is_executable_file(&bin)
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Reconciles pending post-swap recovery, stale temp files, `state.json`, and (when enabled)
/// user `receipt.json` inside a user-scope managed CLI directory while holding its exclusive
/// `ScopeFileLock`.
///
/// Ground-truth rule: ONLY reconciles `state.json`/`receipt.json` from `current` when
/// `published_external_link` actually resolves to `<managed_root>/current` -> `canonical_bin`
/// (never treating an unpublished `current` from an interrupted first transition as active!).
/// Strictly sources hashes from immutable `versions/<live_ver>/metadata.json`.
pub(crate) fn reconcile_user_managed_scope_full(
    managed_root: &Path,
    published_external_link: Option<&Path>,
    user_receipt_path: Option<&Path>,
    reconcile_receipt: bool,
    require_published_link: bool,
) {
    let swap_outcome = recover_pending_external_swap_locked(managed_root);
    // CRITICAL: NEVER delete temp entries or mutate mirrors while an unresolved
    // `.pending-swap.json` journal exists (its `tmp_link` may be the sole preserved copy!).
    if matches!(swap_outcome, PendingSwapRecoveryOutcome::Unresolved { .. })
        || fs::symlink_metadata(managed_cli_pending_swap_path(managed_root)).is_ok()
    {
        return;
    }

    if let Ok(entries) = fs::read_dir(managed_root) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            if name_s.starts_with(".state.json.tmp.")
                || name_s.starts_with(".current-tmp-")
                || name_s.starts_with(".alibai-link-tmp-")
                || name_s.starts_with(".receipt.json.tmp-")
                || name_s.starts_with(".atomic-tmp-")
                || name_s.starts_with(".pending-swap.json.tmp-")
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    if let Ok(ver_entries) = fs::read_dir(managed_cli_versions_dir(managed_root)) {
        for entry in ver_entries.flatten() {
            let name = entry.file_name();
            if name.to_string_lossy().starts_with(".promote-tmp-") {
                let p = entry.path();
                if let Ok(m) = fs::symlink_metadata(&p) {
                    if !m.file_type().is_symlink() && m.is_dir() {
                        let _ = fs::remove_dir_all(&p);
                    }
                }
            }
        }
    }

    let Some(validated) = validate_managed_cli(Some(managed_root), false) else {
        return;
    };

    // Ground-truth publication check: if an external link is required or supplied, verify it
    // ACTUALLY resolves to `<managed_root>/current` -> `validated.canonical_bin`!
    let verified_published_link = match published_external_link {
        Some(link) => {
            if fs::read_link(link).ok().as_deref() == Some(validated.current_link.as_path())
                && points_to_canonical_target(link, &validated.canonical_bin)
            {
                Some(link)
            } else {
                return;
            }
        }
        None => {
            if require_published_link {
                return;
            }
            None
        }
    };

    let Some((live_ver, immutable_meta)) =
        load_live_version_dir_and_metadata(managed_root, &validated, None)
    else {
        return;
    };

    let state_path = managed_cli_state_path(managed_root);
    let state_is_missing_or_regular = match fs::symlink_metadata(&state_path) {
        Ok(m) => !m.file_type().is_symlink() && m.is_file(),
        Err(err) if err.kind() == ErrorKind::NotFound => true,
        Err(_) => false,
    };
    if state_is_missing_or_regular {
        let existing_state =
            read_verified_regular_file_bytes(&state_path, MAX_RECEIPT_FILE_BYTES, None)
                .ok()
                .flatten()
                .and_then(|(bytes, _, _)| serde_json::from_slice::<ReconcileStateMirror>(&bytes).ok());

        if let Some(ref meta) = immutable_meta {
            let already_matches = existing_state.as_ref().is_some_and(|st| {
                st.version == meta.version
                    && st.sha256.as_deref() == Some(meta.archive_sha256.as_str())
                    && st.binary_sha256.as_deref() == Some(meta.binary_sha256.as_str())
            });
            if !already_matches {
                let mirror = ReconcileStateMirror {
                    version: meta.version.clone(),
                    sha256: Some(meta.archive_sha256.clone()),
                    binary_sha256: Some(meta.binary_sha256.clone()),
                    updated_at: meta.installed_at.clone(),
                };
                if let Ok(serialized) = serde_json::to_string_pretty(&mirror) {
                    let nanos = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_nanos())
                        .unwrap_or(0);
                    let tmp = managed_root.join(format!(
                        ".state.json.tmp.{}.{nanos}",
                        std::process::id()
                    ));
                    if fs::write(&tmp, format!("{serialized}\n")).is_ok() {
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::PermissionsExt;
                            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
                        }
                        if fs::rename(&tmp, &state_path).is_err() {
                            let _ = fs::remove_file(&tmp);
                        }
                    }
                }
            }
        } else if existing_state
            .as_ref()
            .is_some_and(|st| st.version != live_ver)
        {
            // Legacy fixture without per-version immutable metadata: clear mismatched state.json
            // rather than fabricating fake zeros or mixing binary hash into archive sha256!
            let _ = fs::remove_file(&state_path);
        }
    }

    // Reconstruct missing or stale user receipt when the external link is proven published
    // and verified immutable metadata exists for the live version!
    if reconcile_receipt && immutable_meta.is_some() {
        if let (Some(link), Some(rpath)) = (verified_published_link, user_receipt_path) {
            let receipt_matches = load_cli_install_receipt_from_path_checked(rpath, None)
                .ok()
                .flatten()
                .is_some_and(|rec| {
                    paths_refer_to_same_slot(Path::new(&rec.link_path), link)
                        && Path::new(&rec.target_path) == validated.current_link.as_path()
                });
            if !receipt_matches {
                let _ = save_cli_install_receipt_to_path(rpath, link, &validated.current_link);
            }
        }
    }
}

/// Non-blocking opportunistic reconciliation of user-scope crash drift (pending swap recovery,
/// `state.json`, AND `receipt.json` when published) on read-only status entry.
#[allow(clippy::too_many_arguments)]
pub(crate) fn reconcile_user_managed_scope_opportunistic_with_context(
    managed_root: &Path,
    target_link: &Path,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    global_managed_root: Option<&Path>,
    user_receipt_path: Option<&Path>,
) {
    if let Ok(Some(_lock)) = ScopeFileLock::try_acquire_existing(managed_root) {
        recover_pending_external_swap_locked(managed_root);
        let published = find_published_user_standalone_link(
            managed_root,
            target_link,
            path_dirs,
            extra_dirs,
            home,
            global_managed_root,
        );
        reconcile_user_managed_scope_full(
            managed_root,
            published.as_deref(),
            user_receipt_path,
            user_receipt_path.is_some(),
            true,
        );
    }
}

fn normalize_dir_path(path: &Path) -> PathBuf {
    path.components().collect()
}

pub fn path_contains_dir(path_dirs: &[PathBuf], target_dir: &Path) -> bool {
    let target_norm = normalize_dir_path(target_dir);
    let target_canon = fs::canonicalize(target_dir).ok();
    path_dirs.iter().any(|dir| {
        if normalize_dir_path(dir) == target_norm {
            return true;
        }
        if let (Some(ref tc), Ok(dc)) = (&target_canon, fs::canonicalize(dir)) {
            return &dc == tc;
        }
        false
    })
}

pub fn user_scope_bin_dir(home: Option<&Path>) -> Option<PathBuf> {
    let home_dir = home?;
    if !home_dir.is_absolute() {
        return None;
    }
    Some(home_dir.join(".local").join("bin"))
}

/// Returns `~/.local/bin/alibai` ONLY when `~/.local/bin` is genuinely present on
/// the active `PATH`, writable by the current user, distinct from `target_link`,
/// and not shadowed by an earlier non-bundled `alibai` entry on `PATH`.
pub fn detect_user_scope_option(
    target_link: &Path,
    path_dirs: &[PathBuf],
    home: Option<&Path>,
    sidecar_canonical: Option<&Path>,
) -> Option<PathBuf> {
    let user_bin = user_scope_bin_dir(home)?;
    if !path_contains_dir(path_dirs, &user_bin) {
        return None;
    }
    if !is_path_writable(&user_bin) {
        return None;
    }
    let user_link = user_bin.join("alibai");
    if paths_refer_to_same_slot(&user_link, target_link) {
        return None;
    }

    let user_bin_norm = normalize_dir_path(&user_bin);
    let user_bin_canon = fs::canonicalize(&user_bin).ok();
    for dir in path_dirs {
        let same_as_user_bin = normalize_dir_path(dir) == user_bin_norm
            || user_bin_canon
                .as_ref()
                .zip(fs::canonicalize(dir).ok())
                .is_some_and(|(a, b)| *a == b);
        if same_as_user_bin {
            break;
        }
        let candidate = dir.join("alibai");
        if fs::symlink_metadata(&candidate).is_ok()
            && !sidecar_canonical
                .is_some_and(|canonical| points_to_canonical_target(&candidate, canonical))
        {
            return None;
        }
    }

    Some(user_link)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ElevatedTargetExpectation {
    Absent,
    Symlink { raw_target: PathBuf },
    RegularFile { dev: u64, ino: u64 },
}

pub fn allow_elevated_override_path() -> bool {
    cfg!(feature = "qa-elevated-link-override")
}

/// Normalizes a macOS `/tmp/...` path to `/private/tmp/...` ONLY for QA override validation
/// (since `/tmp` is an OS symlink to `/private/tmp` on macOS). Rejects any path with `.` or `..`
/// or prefix components so relative traversal can never sneak past prefix matching.
fn normalize_strict_absolute_path(path: &Path) -> Result<PathBuf, String> {
    use std::path::Component;

    let raw = path.to_string_lossy();
    if raw.contains('\0') || raw.contains('\n') || raw.contains('\r') {
        return Err("CLI link path contains forbidden control characters.".to_owned());
    }
    if !path.is_absolute() {
        return Err("CLI link path must be absolute.".to_owned());
    }
    if raw.split(['/', '\\']).any(|seg| seg == "." || seg == "..") {
        return Err(format!(
            "Refusing elevated install for path containing relative segments: {}",
            path.display()
        ));
    }
    let mut rebuilt = PathBuf::new();
    for component in path.components() {
        match component {
            Component::RootDir => rebuilt.push(Path::new("/")),
            Component::Normal(part) => rebuilt.push(part),
            Component::CurDir | Component::ParentDir | Component::Prefix(_) => {
                return Err(format!(
                    "Refusing elevated install for path containing relative or non-normal components: {}",
                    path.display()
                ));
            }
        }
    }
    Ok(rebuilt)
}

fn collect_parent_prefixes(parent: &Path) -> Vec<PathBuf> {
    use std::path::Component;

    let mut prefixes = Vec::new();
    let mut acc = PathBuf::new();
    for component in parent.components() {
        match component {
            Component::RootDir => acc.push(Path::new("/")),
            Component::Normal(part) => {
                acc.push(part);
                prefixes.push(acc.clone());
            }
            _ => {}
        }
    }
    prefixes
}

fn ensure_no_symlinked_ancestors(parent: &Path) -> Result<(), String> {
    for prefix in collect_parent_prefixes(parent) {
        match fs::symlink_metadata(&prefix) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "Refusing elevated install through symlinked parent directory: {}",
                        prefix.display()
                    ));
                }
                if !meta.is_dir() {
                    return Err(format!(
                        "Parent path component is not a directory: {}",
                        prefix.display()
                    ));
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => break,
            Err(err) => {
                return Err(format!(
                    "Failed to verify parent directory {}: {err}",
                    prefix.display()
                ));
            }
        }
    }
    Ok(())
}

/// Validates and normalizes the target link path for elevated privilege escalation.
/// - In production builds (`allow_override_for_qa == false`), elevation is strictly restricted
///   to `DEFAULT_CLI_LINK_PATH` (`/usr/local/bin/alibai`).
/// - In QA builds (`allow_override_for_qa == true`), elevation also allows an isolated path
///   strictly under `/private/tmp/...` (normalizing macOS `/tmp/...` -> `/private/tmp/...`).
/// - In both modes: rejects `.`/`..` components, non-`alibai` filenames, control characters,
///   symlinked parent/ancestor directories, and existing directories at the target slot.
pub fn validate_elevated_link_path_with_policy(
    link_path: &Path,
    allow_override_for_qa: bool,
) -> Result<PathBuf, String> {
    let strict = normalize_strict_absolute_path(link_path)?;
    if strict.file_name().and_then(|n| n.to_str()) != Some("alibai") {
        return Err(format!(
            "Refusing to run elevated install for unexpected filename: {}",
            strict.display()
        ));
    }

    let default_path = Path::new(DEFAULT_CLI_LINK_PATH);
    let resolved = if strict == default_path {
        strict
    } else if allow_override_for_qa {
        let qa_path = if let Ok(rel) = strict.strip_prefix("/tmp") {
            Path::new("/private/tmp").join(rel)
        } else {
            strict
        };
        let rel_under_tmp = qa_path.strip_prefix("/private/tmp").map_err(|_| {
            format!(
                "QA elevated install only permits {DEFAULT_CLI_LINK_PATH} or an isolated path under /private/tmp/ (got {}).",
                qa_path.display()
            )
        })?;
        // Require at least one isolated subdirectory under /private/tmp/<subdir>/alibai
        if rel_under_tmp.components().count() < 2 {
            return Err(format!(
                "QA elevated install requires an isolated subdirectory under /private/tmp/ (got {}).",
                qa_path.display()
            ));
        }
        qa_path
    } else {
        return Err(format!(
            "Elevated installation is restricted to the default system path ({DEFAULT_CLI_LINK_PATH})."
        ));
    };

    let parent = resolved
        .parent()
        .ok_or_else(|| "CLI link path has no parent directory.".to_owned())?;
    if parent == Path::new("/") || parent.as_os_str().is_empty() {
        return Err("Refusing to link directly inside root directory.".to_owned());
    }
    ensure_no_symlinked_ancestors(parent)?;

    if let Ok(meta) = fs::symlink_metadata(&resolved) {
        if meta.file_type().is_dir() {
            return Err(format!(
                "Refusing to overwrite directory at {}.",
                resolved.display()
            ));
        }
    }
    Ok(resolved)
}

#[cfg(unix)]
pub fn capture_elevated_target_expectation(
    link_path: &Path,
    force: bool,
) -> Result<ElevatedTargetExpectation, String> {
    use std::os::unix::fs::MetadataExt;

    match fs::symlink_metadata(link_path) {
        Err(err) if err.kind() == ErrorKind::NotFound => {
            if force {
                Ok(ElevatedTargetExpectation::Absent)
            } else {
                Ok(ElevatedTargetExpectation::Absent)
            }
        }
        Err(err) => Err(format!(
            "Failed to inspect target {} before authorization: {err}",
            link_path.display()
        )),
        Ok(meta) => {
            if !force {
                return Err(format!(
                    "Target {} already exists; refusing to overwrite without explicit confirmation.",
                    link_path.display()
                ));
            }
            if meta.file_type().is_symlink() {
                let raw_target = fs::read_link(link_path).map_err(|err| {
                    format!(
                        "Failed to read existing symlink target at {}: {err}",
                        link_path.display()
                    )
                })?;
                let raw_str = raw_target.to_string_lossy();
                if raw_str.contains('\0') || raw_str.contains('\n') || raw_str.contains('\r') {
                    return Err(
                        "Existing symlink target contains forbidden control characters.".to_owned(),
                    );
                }
                Ok(ElevatedTargetExpectation::Symlink { raw_target })
            } else if meta.is_file() {
                Ok(ElevatedTargetExpectation::RegularFile {
                    dev: meta.dev(),
                    ino: meta.ino(),
                })
            } else {
                Err(format!(
                    "Refusing to overwrite non-file entry at {}.",
                    link_path.display()
                ))
            }
        }
    }
}

#[cfg(not(unix))]
pub fn capture_elevated_target_expectation(
    _link_path: &Path,
    _force: bool,
) -> Result<ElevatedTargetExpectation, String> {
    Err("Elevated CLI installation is only supported on Unix systems.".to_owned())
}

#[cfg(test)]
pub fn build_elevated_install_shell_command_with_policy(
    link_path: &Path,
    sidecar_canonical: &Path,
    expectation: &ElevatedTargetExpectation,
    unique_suffix: &str,
    allow_override_for_qa: bool,
) -> Result<String, String> {
    let validated_link = validate_elevated_link_path_with_policy(link_path, allow_override_for_qa)?;
    let validated_sidecar = normalize_strict_absolute_path(sidecar_canonical)?;
    let parent = validated_link
        .parent()
        .ok_or_else(|| "CLI link path has no parent directory.".to_owned())?;

    let mut script_parts: Vec<String> = Vec::new();
    // Execution-time parent/ancestor symlink guard (defends against parent swapped during auth wait).
    for prefix in collect_parent_prefixes(parent) {
        let qp = shell_quote(&prefix);
        script_parts.push(format!(
            "if [ -L {qp} ] || {{ [ -e {qp} ] && [ ! -d {qp} ]; }}; then echo 'Parent path is not a real directory' >&2; exit 73; fi"
        ));
    }
    let q_parent = shell_quote(parent);
    let q_sidecar = shell_quote(&validated_sidecar);
    let q_link = shell_quote(&validated_link);
    script_parts.push(format!("/bin/mkdir -p {q_parent}"));
    script_parts.push(format!(
        "if [ -L {q_parent} ] || [ ! -d {q_parent} ]; then echo 'Parent directory changed during authorization' >&2; exit 73; fi"
    ));

    match expectation {
        ElevatedTargetExpectation::Absent => {
            // Fresh install: refuse if anything appeared at target while waiting for auth.
            script_parts.push(format!(
                "if [ -e {q_link} ] || [ -L {q_link} ]; then echo 'Target appeared during authorization; refusing to overwrite' >&2; exit 75; fi"
            ));
            script_parts.push(format!("/bin/ln -s {q_sidecar} {q_link}"));
        }
        ElevatedTargetExpectation::Symlink { raw_target } => {
            let raw_str = raw_target.to_string_lossy();
            if raw_str.contains('\0') || raw_str.contains('\n') || raw_str.contains('\r') {
                return Err("Expected symlink target contains forbidden control characters.".to_owned());
            }
            if unique_suffix.is_empty()
                || !unique_suffix
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return Err("Invalid temporary link suffix.".to_owned());
            }
            let tmp_link = parent.join(format!(".alibai-link-tmp-{unique_suffix}"));
            let q_tmp = shell_quote(&tmp_link);
            let q_expected = shell_quote(raw_target);
            // Re-verify symlink still points to the exact pre-auth target before atomic swap.
            script_parts.push(format!(
                "if [ ! -L {q_link} ] || [ \"$(/usr/bin/readlink {q_link})\" != {q_expected} ]; then echo 'Target changed during authorization; refusing to overwrite' >&2; exit 75; fi"
            ));
            script_parts.push(format!(
                "/bin/ln -s {q_sidecar} {q_tmp} && if [ -L {q_link} ] && [ \"$(/usr/bin/readlink {q_link})\" = {q_expected} ]; then /bin/mv -f {q_tmp} {q_link}; else /bin/rm -f {q_tmp}; echo 'Target changed during authorization; refusing to overwrite' >&2; exit 75; fi || {{ /bin/rm -f {q_tmp}; exit 1; }}"
            ));
        }
        ElevatedTargetExpectation::RegularFile { dev, ino } => {
            if unique_suffix.is_empty()
                || !unique_suffix
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return Err("Invalid temporary link suffix.".to_owned());
            }
            let tmp_link = parent.join(format!(".alibai-link-tmp-{unique_suffix}"));
            let q_tmp = shell_quote(&tmp_link);
            let stat_fmt = if cfg!(target_os = "macos") {
                "-f '%d:%i'"
            } else {
                "-c '%d:%i'"
            };
            let expected_id = format!("{dev}:{ino}");
            script_parts.push(format!(
                "if [ -L {q_link} ] || [ ! -f {q_link} ] || [ \"$(/usr/bin/stat {stat_fmt} {q_link})\" != '{expected_id}' ]; then echo 'Target changed during authorization; refusing to overwrite' >&2; exit 75; fi"
            ));
            script_parts.push(format!(
                "/bin/ln -s {q_sidecar} {q_tmp} && if [ ! -L {q_link} ] && [ -f {q_link} ] && [ \"$(/usr/bin/stat {stat_fmt} {q_link})\" = '{expected_id}' ]; then /bin/mv -f {q_tmp} {q_link}; else /bin/rm -f {q_tmp}; echo 'Target changed during authorization; refusing to overwrite' >&2; exit 75; fi || {{ /bin/rm -f {q_tmp}; exit 1; }}"
            ));
        }
    }

    Ok(script_parts.join(" && "))
}

pub fn is_macos_auth_canceled(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    stderr.contains("(-128)")
        || lower.contains("error number -128")
        || lower.contains("user canceled")
        || lower.contains("user cancelled")
}

pub fn classify_osascript_output(
    success: bool,
    exit_code: Option<i32>,
    stderr: &str,
) -> ElevatedExecResult {
    if success {
        return ElevatedExecResult::Succeeded;
    }
    if is_macos_auth_canceled(stderr) {
        return ElevatedExecResult::Canceled;
    }
    let detail = stderr.trim();
    if !detail.is_empty() {
        ElevatedExecResult::Failed(detail.to_owned())
    } else if let Some(code) = exit_code {
        ElevatedExecResult::Failed(format!("Administrator authorization failed (exit code {code})."))
    } else {
        ElevatedExecResult::Failed("Administrator authorization failed.".to_owned())
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn run_elevated_macos_with_prompt(shell_cmd: &str, prompt: &str) -> ElevatedExecResult {
    match Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg("on run argv")
        .arg("-e")
        .arg("do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges")
        .arg("-e")
        .arg("end run")
        .arg("--")
        .arg(shell_cmd)
        .arg(prompt)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
    {
        Ok(output) => classify_osascript_output(
            output.status.success(),
            output.status.code(),
            &String::from_utf8_lossy(&output.stderr),
        ),
        Err(err) => ElevatedExecResult::Failed(format!(
            "Failed to launch macOS authorization dialog: {err}"
        )),
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn run_elevated_macos_with_prompt(_shell_cmd: &str, _prompt: &str) -> ElevatedExecResult {
    ElevatedExecResult::Failed(
        "Elevated CLI administration is only supported on macOS.".to_owned(),
    )
}

pub(crate) fn run_elevated_macos_install(shell_cmd: &str) -> ElevatedExecResult {
    run_elevated_macos_with_prompt(
        shell_cmd,
        "Alibai needs administrator permission to install the 'alibai' command.",
    )
}

pub(crate) fn run_elevated_macos_cli_update(shell_cmd: &str) -> ElevatedExecResult {
    run_elevated_macos_with_prompt(
        shell_cmd,
        "Alibai needs administrator permission to update the global 'alibai' CLI.",
    )
}

pub(crate) fn run_elevated_macos_cli_uninstall(shell_cmd: &str) -> ElevatedExecResult {
    run_elevated_macos_with_prompt(
        shell_cmd,
        "Alibai needs administrator permission to remove the global 'alibai' CLI.",
    )
}

fn default_extra_search_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = EXTRA_SEARCH_DIRS.iter().map(PathBuf::from).collect();
    if let Some(home_dir) = home {
        dirs.push(home_dir.join(".local").join("bin"));
    }
    dirs
}

pub(crate) fn configured_extra_search_dirs() -> Vec<PathBuf> {
    if let Ok(raw) = std::env::var(CLI_EXTRA_DIRS_ENV) {
        if raw.trim().is_empty() {
            return Vec::new();
        }
        return std::env::split_paths(&raw)
            .filter(|dir| !dir.as_os_str().is_empty())
            .collect();
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    default_extra_search_dirs(home.as_deref())
}

pub fn configured_target_link_path() -> PathBuf {
    if let Ok(raw) = std::env::var(CLI_LINK_PATH_ENV) {
        let trimmed = raw.trim();
        let candidate = Path::new(trimmed);
        if !trimmed.is_empty() && candidate.is_absolute() {
            return candidate.to_path_buf();
        }
    }
    PathBuf::from(DEFAULT_CLI_LINK_PATH)
}

fn collect_search_dirs_with_extra(
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();

    for dir in path_dirs.iter().chain(extra_dirs.iter()) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if seen.insert(dir.clone()) {
            dirs.push(dir.clone());
        }
    }

    dirs
}

#[cfg(test)]
fn collect_search_dirs(path_dirs: &[PathBuf], include_standard_dirs: bool) -> Vec<PathBuf> {
    let extra = if include_standard_dirs {
        configured_extra_search_dirs()
    } else {
        Vec::new()
    };
    collect_search_dirs_with_extra(path_dirs, &extra)
}

pub(crate) fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn validate_bundled_sidecar(
    sidecar_bin: Option<&Path>,
    require_version_probe: bool,
) -> Result<(PathBuf, Option<String>), String> {
    let Some(path) = sidecar_bin else {
        return Err("Bundled sidecar path could not be resolved.".to_owned());
    };
    let canonical = fs::canonicalize(path)
        .map_err(|err| format!("Bundled sidecar not found at {}: {err}", path.display()))?;
    if !canonical.is_file() {
        return Err(format!(
            "Bundled sidecar is not a regular file: {}",
            canonical.display()
        ));
    }
    if !is_executable_file(&canonical) {
        return Err(format!(
            "Bundled sidecar is not executable: {}",
            canonical.display()
        ));
    }
    if !require_version_probe {
        return Ok((canonical, None));
    }
    match probe_cli_version(&canonical) {
        Some(version) => Ok((canonical, Some(version))),
        None => Err(format!(
            "Bundled sidecar failed executable version check: {}",
            canonical.display()
        )),
    }
}

pub(crate) fn points_to_canonical_target(candidate: &Path, expected_canonical: &Path) -> bool {
    fs::canonicalize(candidate)
        .map(|resolved| resolved == expected_canonical)
        .unwrap_or(false)
}

fn describe_existing_target(candidate: &Path) -> Option<PathBuf> {
    let meta = fs::symlink_metadata(candidate).ok()?;
    if !meta.file_type().is_symlink() {
        return None;
    }
    fs::canonicalize(candidate)
        .ok()
        .or_else(|| fs::read_link(candidate).ok())
}

fn is_broken_app_symlink_with_context(
    candidate: &Path,
    user_managed_root: Option<&Path>,
    global_managed_root: Option<&Path>,
    receipt: Option<&CliInstallReceipt>,
    global_receipt: Option<&CliInstallReceipt>,
) -> Option<PathBuf> {
    let meta = fs::symlink_metadata(candidate).ok()?;
    if !meta.file_type().is_symlink() {
        return None;
    }
    if !matches!(
        fs::canonicalize(candidate),
        Err(ref err) if err.kind() == ErrorKind::NotFound || err.kind() == ErrorKind::NotADirectory
    ) {
        return None;
    }
    let raw_target = fs::read_link(candidate).ok()?;
    let target_str = raw_target.to_string_lossy();
    if target_str.contains("Alibai.app") || target_str.contains("alibai-sidecar") {
        return Some(raw_target);
    }
    if matches_recorded_receipt(candidate, &raw_target, receipt)
        || matches_recorded_receipt(candidate, &raw_target, global_receipt)
    {
        return Some(raw_target);
    }
    for root in [user_managed_root, global_managed_root].into_iter().flatten() {
        if raw_target == managed_cli_current_link(root) || raw_target.starts_with(root) {
            return Some(raw_target);
        }
    }
    None
}

#[derive(Debug)]
enum SymlinkOwnershipProbe {
    OwnedLive(PathBuf),
    OwnedDanglingReceipt(PathBuf),
    NotOwned {
        target: Option<PathBuf>,
        dangling: bool,
    },
    Disappeared,
    AccessError(std::io::Error),
}

fn matches_recorded_receipt(
    candidate: &Path,
    raw_target: &Path,
    receipt: Option<&CliInstallReceipt>,
) -> bool {
    let Some(rec) = receipt else {
        return false;
    };
    paths_refer_to_same_slot(candidate, Path::new(&rec.link_path))
        && raw_target == Path::new(&rec.target_path)
}

fn current_raw_target_is_managed_version_bin(
    cur_raw: &Path,
    managed_root: &Path,
    root_canon: &Path,
) -> bool {
    let Some(raw_str) = cur_raw.to_str() else {
        return false;
    };
    if raw_str.is_empty() || raw_str.ends_with('/') {
        return false;
    }
    let check_rel = |rel: &str| -> bool {
        let mut parts = rel.split('/');
        let Some(ver) = parts.next() else {
            return false;
        };
        let Some(bin) = parts.next() else {
            return false;
        };
        let Some(exe) = parts.next() else {
            return false;
        };
        parts.next().is_none()
            && !ver.is_empty()
            && ver != "."
            && ver != ".."
            && bin == "bin"
            && exe == "alibai"
    };
    for prefix in [managed_root, root_canon] {
        if let Some(prefix_str) = prefix.to_str() {
            if !prefix_str.is_empty() {
                let versions_prefix = format!("{prefix_str}/versions/");
                if let Some(rel) = raw_str.strip_prefix(&versions_prefix) {
                    if check_rel(rel) {
                        return true;
                    }
                }
            }
        }
    }
    raw_str
        .strip_prefix("versions/")
        .is_some_and(check_rel)
}

/// Strictly proves whether a symlink at `link_path` (with `raw_target`) is an authenticated
/// standalone CLI slot reference for `managed_root`, with exact 1:1 parity against
/// `ELEVATED_GLOBAL_CLI_UNINSTALL_PERL::is_proven_standalone_slot_link`.
///
/// NEVER grants deletion exceptions from path-prefix-only or raw-parent-only matches:
/// - Live link: MUST resolve canonically to `validated_managed_bin` (already verified for
///   ownership, POSIX mode, macOS ACLs, containment, and execute bits).
/// - Dangling link: MUST single-hop directly to the exact `<managed_root>/current` symlink inode
///   (`lstat` `(dev, ino)` match + safe ownership/POSIX/ACLs), whose own target strictly points
///   to `<managed_root>/versions/<ver>/bin/alibai`, AND MUST match the authenticated install
///   receipt (`<global_root>/receipt.json` for global scope or `user_receipt` for user scope).
fn is_proven_standalone_slot_link(
    link_path: &Path,
    raw_target: &Path,
    managed_root: &Path,
    validated_managed_bin: Option<&Path>,
    global_policy: Option<&GlobalRootOwnershipPolicy>,
    user_receipt: Option<&CliInstallReceipt>,
) -> bool {
    if let Some(policy) = global_policy {
        if verify_global_managed_root_safe(managed_root, policy).is_err() {
            return false;
        }
        if verify_global_link_path_safe(link_path, policy).is_err() {
            return false;
        }
    }

    match fs::canonicalize(link_path) {
        Ok(resolved) => validated_managed_bin.is_some_and(|expected| resolved == expected),
        Err(err)
            if err.kind() == ErrorKind::NotFound || err.kind() == ErrorKind::NotADirectory =>
        {
            let Some(raw_str) = raw_target.to_str() else {
                return false;
            };
            if raw_str.is_empty() || raw_str.ends_with('/') {
                return false;
            }
            let Ok(root_canon) = fs::canonicalize(managed_root) else {
                return false;
            };
            let hop = if raw_target.is_absolute() {
                raw_target.to_path_buf()
            } else {
                let Some(link_parent) = link_path.parent() else {
                    return false;
                };
                link_parent.join(raw_target)
            };
            if hop.file_name().and_then(|n| n.to_str()) != Some(MANAGED_CLI_CURRENT_NAME) {
                return false;
            }
            let Some(hop_parent_canon) = hop.parent().and_then(|p| fs::canonicalize(p).ok())
            else {
                return false;
            };
            if hop_parent_canon != root_canon {
                return false;
            }

            let cur_path = managed_cli_current_link(managed_root);
            let Ok(cur_meta) = fs::symlink_metadata(&cur_path) else {
                return false;
            };
            if !cur_meta.file_type().is_symlink() {
                return false;
            }
            if let Some(policy) = global_policy {
                if check_unix_root_owned_and_not_group_world_writable(
                    &cur_path, &cur_meta, policy, true,
                )
                .is_err()
                {
                    return false;
                }
            }

            let Ok(hop_meta) = fs::symlink_metadata(&hop) else {
                return false;
            };
            if !hop_meta.file_type().is_symlink() {
                return false;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if hop_meta.dev() != cur_meta.dev() || hop_meta.ino() != cur_meta.ino() {
                    return false;
                }
            }

            let Ok(cur_raw) = fs::read_link(&cur_path) else {
                return false;
            };
            if !current_raw_target_is_managed_version_bin(&cur_raw, managed_root, &root_canon) {
                return false;
            }

            if let Some(policy) = global_policy {
                let Ok(Some(global_rec)) =
                    load_global_cli_install_receipt_with_policy(managed_root, policy)
                else {
                    return false;
                };
                matches_recorded_receipt(link_path, raw_target, Some(&global_rec))
            } else {
                matches_recorded_receipt(link_path, raw_target, user_receipt)
            }
        }
        Err(_) => false,
    }
}

/// Strictly proves whether a symlink at `candidate` is owned by THIS Alibai desktop app
/// (either pointing live to the bundled sidecar or scope-appropriate validated standalone CLI,
/// or matching an exact recorded install receipt when dangling).
/// Never allows a global-scope link to claim ownership of a user-writable standalone target,
/// never assumes ownership from a target path suffix heuristic, and never conflates
/// permission/access errors with `NotFound`/dangling symlinks.
fn probe_cli_symlink_ownership(
    candidate: &Path,
    candidate_scope: CliInstallScope,
    sidecar_canonical: Option<&Path>,
    user_managed_canonical: Option<&Path>,
    global_managed_canonical: Option<&Path>,
    receipt: Option<&CliInstallReceipt>,
    global_receipt: Option<&CliInstallReceipt>,
) -> SymlinkOwnershipProbe {
    let raw_target = match fs::read_link(candidate) {
        Ok(target) => target,
        Err(err) if err.kind() == ErrorKind::NotFound => return SymlinkOwnershipProbe::Disappeared,
        Err(err) => return SymlinkOwnershipProbe::AccessError(err),
    };

    let scope_managed_canonical = match candidate_scope {
        CliInstallScope::User => user_managed_canonical,
        CliInstallScope::Global => global_managed_canonical,
    };

    match fs::canonicalize(candidate) {
        Ok(canonical_target) => {
            let owned_sidecar =
                sidecar_canonical.is_some_and(|expected| canonical_target == expected);
            let owned_managed =
                scope_managed_canonical.is_some_and(|expected| canonical_target == expected);
            if owned_sidecar || owned_managed {
                SymlinkOwnershipProbe::OwnedLive(canonical_target)
            } else {
                SymlinkOwnershipProbe::NotOwned {
                    target: Some(canonical_target),
                    dangling: false,
                }
            }
        }
        Err(err)
            if err.kind() == ErrorKind::NotFound || err.kind() == ErrorKind::NotADirectory =>
        {
            if matches_recorded_receipt(candidate, &raw_target, receipt)
                || matches_recorded_receipt(candidate, &raw_target, global_receipt)
            {
                SymlinkOwnershipProbe::OwnedDanglingReceipt(raw_target)
            } else {
                SymlinkOwnershipProbe::NotOwned {
                    target: Some(raw_target),
                    dangling: true,
                }
            }
        }
        Err(err) => SymlinkOwnershipProbe::AccessError(err),
    }
}

fn classify_existing_cli_with_context(
    candidate: &Path,
    resolved_target: Option<&Path>,
    user_managed_root: Option<&Path>,
    global_managed_root: Option<&Path>,
    receipt: Option<&CliInstallReceipt>,
    global_receipt: Option<&CliInstallReceipt>,
) -> ExistingCliKind {
    if is_broken_app_symlink_with_context(
        candidate,
        user_managed_root,
        global_managed_root,
        receipt,
        global_receipt,
    )
    .is_some()
    {
        return ExistingCliKind::BrokenAppSymlink;
    }

    let check_npm_hint = |path: &Path| {
        let lower = path.to_string_lossy().to_ascii_lowercase();
        lower.contains("node_modules/alibai")
            || lower.contains("node_modules\\alibai")
            || lower.contains("/.nvm/")
            || lower.contains("/.fnm/")
            || lower.contains("/.volta/")
            || lower.contains("/.asdf/")
            || lower.contains("/.nodenv/")
            || lower.contains("/npm/")
            || lower.contains("/pnpm/")
            || lower.contains("/yarn/")
            || lower.ends_with("/dist/cli.js")
            || lower.ends_with("\\dist\\cli.js")
    };

    if check_npm_hint(candidate) || resolved_target.is_some_and(check_npm_hint) {
        return ExistingCliKind::Npm;
    }

    // Fallback: inspect first line shebang for node scripts.
    let inspect_path = resolved_target.unwrap_or(candidate);
    if let Ok(bytes) = fs::read(inspect_path) {
        let head = String::from_utf8_lossy(&bytes[..bytes.len().min(128)]);
        if head.starts_with("#!") && head.contains("node") {
            return ExistingCliKind::Npm;
        }
    }

    ExistingCliKind::Other
}

pub fn parse_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    for token in raw.split_whitespace() {
        let candidate = token
            .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '-')
            .trim_start_matches('v');
        let core = candidate.split(['-', '+']).next().unwrap_or_default();
        let mut parts = core.split('.');
        let (Some(a), Some(b), Some(c), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if let (Ok(major), Ok(minor), Ok(patch)) =
            (a.parse::<u64>(), b.parse::<u64>(), c.parse::<u64>())
        {
            return Some((major, minor, patch));
        }
    }
    None
}

pub fn is_legacy_outdated_version(version: Option<&str>) -> bool {
    let Some(raw) = version else {
        return false;
    };
    let Some((major, minor, _patch)) = parse_semver_tuple(raw) else {
        return false;
    };
    (major, minor) < (0, 10)
}

pub(crate) fn probe_cli_version(binary: &Path) -> Option<String> {
    if !is_executable_file(binary) {
        return None;
    }
    let mut child = Command::new(binary)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + VERSION_PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let output = child.wait_with_output().ok()?;
                let text = String::from_utf8_lossy(&output.stdout);
                let (maj, min, pat) = parse_semver_tuple(&text)?;
                return Some(format!("{maj}.{min}.{pat}"));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(_) => return None,
        }
    }
}

pub(crate) fn paths_refer_to_same_slot(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (
        a.parent().and_then(|p| fs::canonicalize(p).ok()),
        b.parent().and_then(|p| fs::canonicalize(p).ok()),
    ) {
        (Some(pa), Some(pb)) => pa == pb && a.file_name() == b.file_name(),
        _ => false,
    }
}

pub fn inspect_cli_status(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    probe_versions: bool,
) -> CliStatus {
    let home = current_home_dir();
    inspect_cli_status_with_context(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        home.as_deref(),
        current_user_is_admin(),
        probe_versions,
    )
}

pub fn inspect_cli_status_with_context(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    is_admin_user: bool,
    probe_versions: bool,
) -> CliStatus {
    let user_managed_root = managed_cli_root_dir_for_home(home);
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
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        home,
        user_managed_root.as_deref(),
        Some(global_managed_root.as_path()),
        &global_policy,
        receipt.as_ref(),
        global_receipt.as_ref(),
        receipt_path.as_deref(),
        is_admin_user,
        probe_versions,
    )
}

#[allow(clippy::too_many_arguments)]
#[cfg(test)]
pub(crate) fn inspect_cli_status_with_managed_root(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    managed_root: Option<&Path>,
    receipt: Option<&CliInstallReceipt>,
    is_admin_user: bool,
    probe_versions: bool,
) -> CliStatus {
    let global_policy = GlobalRootOwnershipPolicy::strict_root();
    inspect_cli_status_with_roots(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        home,
        managed_root,
        None,
        &global_policy,
        receipt,
        None,
        is_admin_user,
        probe_versions,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn inspect_cli_status_with_roots(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    user_managed_root: Option<&Path>,
    global_managed_root: Option<&Path>,
    global_ownership_policy: &GlobalRootOwnershipPolicy,
    receipt: Option<&CliInstallReceipt>,
    global_receipt: Option<&CliInstallReceipt>,
    is_admin_user: bool,
    probe_versions: bool,
) -> CliStatus {
    inspect_cli_status_with_roots_and_receipt_path(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        home,
        user_managed_root,
        global_managed_root,
        global_ownership_policy,
        receipt,
        global_receipt,
        None,
        is_admin_user,
        probe_versions,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn inspect_cli_status_with_roots_and_receipt_path(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    user_managed_root: Option<&Path>,
    global_managed_root: Option<&Path>,
    global_ownership_policy: &GlobalRootOwnershipPolicy,
    receipt: Option<&CliInstallReceipt>,
    global_receipt: Option<&CliInstallReceipt>,
    user_receipt_path: Option<&Path>,
    is_admin_user: bool,
    probe_versions: bool,
) -> CliStatus {
    inspect_cli_status_with_roots_receipt_and_reconcile(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        home,
        user_managed_root,
        global_managed_root,
        global_ownership_policy,
        receipt,
        global_receipt,
        user_receipt_path,
        is_admin_user,
        probe_versions,
        true,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn inspect_cli_status_with_roots_receipt_and_reconcile(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    user_managed_root: Option<&Path>,
    global_managed_root: Option<&Path>,
    global_ownership_policy: &GlobalRootOwnershipPolicy,
    receipt: Option<&CliInstallReceipt>,
    global_receipt: Option<&CliInstallReceipt>,
    user_receipt_path: Option<&Path>,
    is_admin_user: bool,
    probe_versions: bool,
    allow_opportunistic_reconcile: bool,
) -> CliStatus {
    if allow_opportunistic_reconcile {
        if let Some(umr) = user_managed_root {
            reconcile_user_managed_scope_opportunistic_with_context(
                umr,
                target_link,
                path_dirs,
                extra_dirs,
                home,
                global_managed_root,
                user_receipt_path,
            );
        }
    }
    let reconciled_user_receipt = user_receipt_path.and_then(load_cli_install_receipt_from_path);
    let receipt = reconciled_user_receipt.as_ref().or(receipt);
    let requires_admin = target_link_requires_admin(target_link);
    let user_managed_cli = validate_managed_cli(user_managed_root, probe_versions);
    let global_managed_cli =
        validate_global_managed_cli(global_managed_root, global_ownership_policy, probe_versions);

    let default_managed_cli = global_managed_cli.as_ref().or(user_managed_cli.as_ref());
    let default_managed_cli_path = default_managed_cli.map(|m| m.current_link.display().to_string());
    let default_managed_cli_version = default_managed_cli.and_then(|m| m.version.clone());

    let user_managed_canonical = user_managed_cli
        .as_ref()
        .map(|m| m.canonical_bin.as_path());
    let global_managed_canonical = global_managed_cli
        .as_ref()
        .map(|m| m.canonical_bin.as_path());

    let (sidecar_canonical, bundled_version) =
        match validate_bundled_sidecar(sidecar_bin, probe_versions) {
            Ok(validated) => validated,
            Err(reason) => {
                let user_scope_link =
                    detect_user_scope_option(target_link, path_dirs, home, None);
                return CliStatus {
                    status: CliStatusKind::SidecarMissing,
                    link_path: target_link.display().to_string(),
                    target_path: None,
                    bundled_path: None,
                    bundled_version: None,
                    active_version: None,
                    cli_source: None,
                    cli_scope: None,
                    managed_cli_path: default_managed_cli_path,
                    managed_cli_version: default_managed_cli_version,
                    metadata_needs_recovery: false,
                    existing_path: None,
                    existing_version: None,
                    existing_kind: None,
                    shadowed_path: None,
                    path_conflict: false,
                    can_replace_directly: false,
                    is_legacy_outdated: false,
                    requires_admin,
                    is_admin_user,
                    user_scope_available: user_scope_link.is_some(),
                    user_scope_link_path: user_scope_link.map(|p| p.display().to_string()),
                    manual_install_command: format_manual_install_command(
                        target_link,
                        Path::new("/Applications/Alibai.app/Contents/MacOS/alibai-sidecar"),
                    ),
                    npm_uninstall_command: NPM_UNINSTALL_COMMAND.to_owned(),
                    error: Some(reason),
                };
            }
        };

    let user_scope_link = detect_user_scope_option(
        target_link,
        path_dirs,
        home,
        Some(&sidecar_canonical),
    );
    let user_scope_available = user_scope_link.is_some();
    let user_scope_link_path = user_scope_link.map(|p| p.display().to_string());

    let matches_scope_standalone = |candidate: &Path, scope: CliInstallScope| -> bool {
        match scope {
            CliInstallScope::User => {
                user_managed_canonical.is_some_and(|mc| points_to_canonical_target(candidate, mc))
            }
            CliInstallScope::Global => {
                global_managed_canonical.is_some_and(|mc| points_to_canonical_target(candidate, mc))
            }
        }
    };

    // Walk PATH directories first, then standard extra directories, preserving exact
    // executable precedence: the FIRST matching `alibai` entry wins.
    let search_dirs = collect_search_dirs_with_extra(path_dirs, extra_dirs);
    let mut winning_ours: Option<(PathBuf, CliSourceKind, CliInstallScope)> = None;
    let mut shadowed_non_ours: Option<PathBuf> = None;

    for dir in &search_dirs {
        let candidate = dir.join("alibai");
        if fs::symlink_metadata(&candidate).is_err() {
            continue;
        }
        let candidate_scope = classify_cli_link_scope(&candidate, home, global_managed_root);
        if matches_scope_standalone(&candidate, candidate_scope) {
            if winning_ours.is_none() {
                winning_ours = Some((candidate, CliSourceKind::Standalone, candidate_scope));
            }
            continue;
        }
        if points_to_canonical_target(&candidate, &sidecar_canonical) {
            if winning_ours.is_none() {
                winning_ours = Some((candidate, CliSourceKind::Bundled, candidate_scope));
            }
            continue;
        }

        // If an app-managed CLI already won earlier in PATH, record this later non-managed
        // entry only as informational `shadowed_path` instead of misclassifying primary status.
        if winning_ours.is_some() {
            if shadowed_non_ours.is_none() {
                shadowed_non_ours = Some(candidate);
            }
            continue;
        }

        let resolved_target = describe_existing_target(&candidate);
        let kind = classify_existing_cli_with_context(
            &candidate,
            resolved_target.as_deref(),
            user_managed_root,
            global_managed_root,
            receipt,
            global_receipt,
        );
        let same_slot = paths_refer_to_same_slot(&candidate, target_link);
        let path_conflict = !same_slot;
        // Safety: only probe `--version` on recognized npm/Alibai CLI installations,
        // never on arbitrary unrecognized `ExistingCliKind::Other` executables.
        let existing_version = if probe_versions && kind == ExistingCliKind::Npm {
            probe_cli_version(&candidate)
        } else {
            None
        };
        let is_legacy_outdated = is_legacy_outdated_version(existing_version.as_deref());

        let status = match kind {
            ExistingCliKind::BrokenAppSymlink => CliStatusKind::BrokenSymlink,
            ExistingCliKind::Npm => CliStatusKind::ExistingNpm,
            ExistingCliKind::Other => CliStatusKind::ExistingOther,
        };

        return CliStatus {
            status,
            link_path: candidate.display().to_string(),
            target_path: resolved_target.as_ref().map(|p| p.display().to_string()),
            bundled_path: Some(sidecar_canonical.display().to_string()),
            bundled_version,
            active_version: existing_version.clone(),
            cli_source: None,
            cli_scope: Some(candidate_scope),
            managed_cli_path: default_managed_cli_path,
            managed_cli_version: default_managed_cli_version,
            metadata_needs_recovery: false,
            existing_path: Some(candidate.display().to_string()),
            existing_version,
            existing_kind: Some(kind),
            shadowed_path: None,
            path_conflict,
            can_replace_directly: same_slot,
            is_legacy_outdated,
            requires_admin: target_link_requires_admin(&candidate),
            is_admin_user,
            user_scope_available: false,
            user_scope_link_path: None,
            manual_install_command: format_manual_install_command_with_force(
                target_link,
                &sidecar_canonical,
                true,
            ),
            npm_uninstall_command: NPM_UNINSTALL_COMMAND.to_owned(),
            error: None,
        };
    }

    // If an app-managed CLI (bundled or standalone) won in PATH, report it immediately.
    if let Some((existing_ours, source, scope)) = winning_ours {
        let target_scope = classify_cli_link_scope(target_link, home, global_managed_root);
        let target_link_is_ours = points_to_canonical_target(target_link, &sidecar_canonical)
            || matches_scope_standalone(target_link, target_scope);
        if shadowed_non_ours.is_none()
            && fs::symlink_metadata(target_link).is_ok()
            && !target_link_is_ours
        {
            shadowed_non_ours = Some(target_link.to_path_buf());
        }
        let scoped_managed = match scope {
            CliInstallScope::User => user_managed_cli.as_ref(),
            CliInstallScope::Global => global_managed_cli.as_ref(),
        };
        let scoped_managed_path = scoped_managed.map(|m| m.current_link.display().to_string());
        let scoped_managed_version = scoped_managed.and_then(|m| m.version.clone());
        let (status, target_display, active_version, effective_requires_admin) = match source {
            CliSourceKind::Standalone => {
                let raw_target = fs::read_link(&existing_ours).ok().unwrap_or_else(|| {
                    scoped_managed
                        .map(|m| m.current_link.clone())
                        .unwrap_or_else(|| sidecar_canonical.clone())
                });
                (
                    CliStatusKind::InstalledStandalone,
                    raw_target.display().to_string(),
                    scoped_managed_version.clone(),
                    scope == CliInstallScope::Global || target_link_requires_admin(&existing_ours),
                )
            }
            CliSourceKind::Bundled => (
                CliStatusKind::InstalledBundled,
                sidecar_canonical.display().to_string(),
                bundled_version.clone(),
                target_link_requires_admin(&existing_ours),
            ),
        };
        let metadata_needs_recovery = if status == CliStatusKind::InstalledStandalone {
            match scope {
                CliInstallScope::Global => global_managed_root.is_some_and(|gmr| {
                    global_managed_metadata_needs_recovery(
                        gmr,
                        &existing_ours,
                        global_ownership_policy,
                    )
                }),
                CliInstallScope::User => user_managed_root.is_some_and(|umr| {
                    user_managed_metadata_needs_recovery(umr, &existing_ours, user_receipt_path)
                }),
            }
        } else {
            false
        };
        return CliStatus {
            status,
            link_path: existing_ours.display().to_string(),
            target_path: Some(target_display),
            bundled_path: Some(sidecar_canonical.display().to_string()),
            bundled_version,
            active_version,
            cli_source: Some(source),
            cli_scope: Some(scope),
            managed_cli_path: scoped_managed_path.or(default_managed_cli_path),
            managed_cli_version: scoped_managed_version.or(default_managed_cli_version),
            metadata_needs_recovery,
            existing_path: None,
            existing_version: None,
            existing_kind: None,
            shadowed_path: shadowed_non_ours.map(|p| p.display().to_string()),
            path_conflict: false,
            can_replace_directly: true,
            is_legacy_outdated: false,
            requires_admin: effective_requires_admin,
            is_admin_user,
            user_scope_available: false,
            user_scope_link_path: None,
            manual_install_command: format_manual_install_command_with_force(
                target_link,
                &sidecar_canonical,
                true,
            ),
            npm_uninstall_command: NPM_UNINSTALL_COMMAND.to_owned(),
            error: None,
        };
    }

    // Inspect target_link directly when its parent was not in search_dirs.
    if fs::symlink_metadata(target_link).is_ok() {
        let target_scope = classify_cli_link_scope(target_link, home, global_managed_root);
        let scoped_managed = match target_scope {
            CliInstallScope::User => user_managed_cli.as_ref(),
            CliInstallScope::Global => global_managed_cli.as_ref(),
        };
        let scoped_managed_path = scoped_managed.map(|m| m.current_link.display().to_string());
        let scoped_managed_version = scoped_managed.and_then(|m| m.version.clone());

        if matches_scope_standalone(target_link, target_scope) {
            let raw_target = fs::read_link(target_link).ok().unwrap_or_else(|| {
                scoped_managed
                    .map(|m| m.current_link.clone())
                    .unwrap_or_else(|| sidecar_canonical.clone())
            });
            let metadata_needs_recovery = match target_scope {
                CliInstallScope::Global => global_managed_root.is_some_and(|gmr| {
                    global_managed_metadata_needs_recovery(
                        gmr,
                        target_link,
                        global_ownership_policy,
                    )
                }),
                CliInstallScope::User => user_managed_root.is_some_and(|umr| {
                    user_managed_metadata_needs_recovery(umr, target_link, user_receipt_path)
                }),
            };
            return CliStatus {
                status: CliStatusKind::InstalledStandalone,
                link_path: target_link.display().to_string(),
                target_path: Some(raw_target.display().to_string()),
                bundled_path: Some(sidecar_canonical.display().to_string()),
                bundled_version,
                active_version: scoped_managed_version.clone(),
                cli_source: Some(CliSourceKind::Standalone),
                cli_scope: Some(target_scope),
                managed_cli_path: scoped_managed_path.or(default_managed_cli_path),
                managed_cli_version: scoped_managed_version.or(default_managed_cli_version),
                metadata_needs_recovery,
                existing_path: None,
                existing_version: None,
                existing_kind: None,
                shadowed_path: None,
                path_conflict: false,
                can_replace_directly: true,
                is_legacy_outdated: false,
                requires_admin: target_scope == CliInstallScope::Global || requires_admin,
                is_admin_user,
                user_scope_available: false,
                user_scope_link_path: None,
                manual_install_command: format_manual_install_command_with_force(
                    target_link,
                    &sidecar_canonical,
                    true,
                ),
                npm_uninstall_command: NPM_UNINSTALL_COMMAND.to_owned(),
                error: None,
            };
        }
        if points_to_canonical_target(target_link, &sidecar_canonical) {
            return CliStatus {
                status: CliStatusKind::InstalledBundled,
                link_path: target_link.display().to_string(),
                target_path: Some(sidecar_canonical.display().to_string()),
                bundled_path: Some(sidecar_canonical.display().to_string()),
                bundled_version: bundled_version.clone(),
                active_version: bundled_version,
                cli_source: Some(CliSourceKind::Bundled),
                cli_scope: Some(target_scope),
                managed_cli_path: scoped_managed_path.or(default_managed_cli_path),
                managed_cli_version: scoped_managed_version.or(default_managed_cli_version),
                metadata_needs_recovery: false,
                existing_path: None,
                existing_version: None,
                existing_kind: None,
                shadowed_path: None,
                path_conflict: false,
                can_replace_directly: true,
                is_legacy_outdated: false,
                requires_admin,
                is_admin_user,
                user_scope_available: false,
                user_scope_link_path: None,
                manual_install_command: format_manual_install_command_with_force(
                    target_link,
                    &sidecar_canonical,
                    true,
                ),
                npm_uninstall_command: NPM_UNINSTALL_COMMAND.to_owned(),
                error: None,
            };
        }

        let resolved_target = describe_existing_target(target_link);
        let kind = classify_existing_cli_with_context(
            target_link,
            resolved_target.as_deref(),
            user_managed_root,
            global_managed_root,
            receipt,
            global_receipt,
        );
        let existing_version = if probe_versions && kind == ExistingCliKind::Npm {
            probe_cli_version(target_link)
        } else {
            None
        };
        let is_legacy_outdated = is_legacy_outdated_version(existing_version.as_deref());
        let status = match kind {
            ExistingCliKind::BrokenAppSymlink => CliStatusKind::BrokenSymlink,
            ExistingCliKind::Npm => CliStatusKind::ExistingNpm,
            ExistingCliKind::Other => CliStatusKind::ExistingOther,
        };

        return CliStatus {
            status,
            link_path: target_link.display().to_string(),
            target_path: resolved_target.as_ref().map(|p| p.display().to_string()),
            bundled_path: Some(sidecar_canonical.display().to_string()),
            bundled_version,
            active_version: existing_version.clone(),
            cli_source: None,
            cli_scope: Some(target_scope),
            managed_cli_path: default_managed_cli_path,
            managed_cli_version: default_managed_cli_version,
            metadata_needs_recovery: false,
            existing_path: Some(target_link.display().to_string()),
            existing_version,
            existing_kind: Some(kind),
            shadowed_path: None,
            path_conflict: false,
            can_replace_directly: true,
            is_legacy_outdated,
            requires_admin,
            is_admin_user,
            user_scope_available: false,
            user_scope_link_path: None,
            manual_install_command: format_manual_install_command_with_force(
                target_link,
                &sidecar_canonical,
                true,
            ),
            npm_uninstall_command: NPM_UNINSTALL_COMMAND.to_owned(),
            error: None,
        };
    }

    CliStatus {
        status: CliStatusKind::NotInstalled,
        link_path: target_link.display().to_string(),
        target_path: None,
        bundled_path: Some(sidecar_canonical.display().to_string()),
        bundled_version,
        active_version: None,
        cli_source: None,
        cli_scope: None,
        managed_cli_path: default_managed_cli_path,
        managed_cli_version: default_managed_cli_version,
        metadata_needs_recovery: false,
        existing_path: None,
        existing_version: None,
        existing_kind: None,
        shadowed_path: None,
        path_conflict: false,
        can_replace_directly: true,
        is_legacy_outdated: false,
        requires_admin,
        is_admin_user,
        user_scope_available,
        user_scope_link_path,
        manual_install_command: format_manual_install_command(target_link, &sidecar_canonical),
        npm_uninstall_command: NPM_UNINSTALL_COMMAND.to_owned(),
        error: None,
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct CliInstallOptions {
    pub replace_existing: bool,
    pub repair_only: bool,
    pub metadata_recovery_only: bool,
    pub elevate: bool,
    pub user_scope: bool,
}

#[allow(clippy::too_many_arguments)]
fn perform_elevated_link<F>(
    link_to_update: &Path,
    sidecar_canonical: &Path,
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    user_managed_root: Option<&Path>,
    global_managed_root: Option<&Path>,
    global_ownership_policy: &GlobalRootOwnershipPolicy,
    receipt: Option<&CliInstallReceipt>,
    global_receipt: Option<&CliInstallReceipt>,
    is_admin_user: bool,
    force: bool,
    allow_override_for_qa: bool,
    success_outcome: CliActionOutcomeKind,
    run_elevated: F,
) -> CliActionResult
where
    F: FnOnce(&str) -> ElevatedExecResult,
{
    let refresh_status = || {
        let refreshed_global_receipt = global_managed_root.and_then(|gr| {
            load_global_cli_install_receipt_with_policy(gr, global_ownership_policy)
                .ok()
                .flatten()
        });
        inspect_cli_status_with_roots(
            target_link,
            sidecar_bin,
            path_dirs,
            extra_dirs,
            home,
            user_managed_root,
            global_managed_root,
            global_ownership_policy,
            receipt,
            refreshed_global_receipt.as_ref().or(global_receipt),
            is_admin_user,
            true,
        )
    };
    if !is_admin_user {
        let status = refresh_status();
        return CliActionResult {
            outcome: CliActionOutcomeKind::PermissionDenied,
            manual_command: Some(format_manual_install_command_with_force(
                link_to_update,
                sidecar_canonical,
                force,
            )),
            message: Some(
                "This macOS account does not have administrator privileges.".to_owned(),
            ),
            status,
        };
    }

    let validated_link =
        match validate_elevated_link_path_with_policy(link_to_update, allow_override_for_qa) {
            Ok(path) => path,
            Err(reason) => {
                let status = refresh_status();
                return CliActionResult {
                    outcome: CliActionOutcomeKind::Failed,
                    manual_command: Some(format_manual_install_command_with_force(
                        link_to_update,
                        sidecar_canonical,
                        force,
                    )),
                    message: Some(reason),
                    status,
                };
            }
        };

    let expectation = match capture_elevated_target_expectation(&validated_link, force) {
        Ok(exp) => exp,
        Err(reason) => {
            let status = refresh_status();
            return CliActionResult {
                outcome: CliActionOutcomeKind::Failed,
                manual_command: Some(format_manual_install_command_with_force(
                    &validated_link,
                    sidecar_canonical,
                    force,
                )),
                message: Some(reason),
                status,
            };
        }
    };

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let unique_suffix = format!("{}-{nanos}", std::process::id());
    let is_isolated_qa_link = validated_link != Path::new(DEFAULT_CLI_LINK_PATH);
    let lock_global_root = global_managed_root.filter(|gr| {
        !(is_isolated_qa_link && *gr == Path::new(DEFAULT_GLOBAL_MANAGED_CLI_DIR))
    });
    let shell_cmd = match build_elevated_install_shell_command_with_scope_lock(
        &validated_link,
        sidecar_canonical,
        &expectation,
        &unique_suffix,
        lock_global_root,
        global_ownership_policy,
        allow_override_for_qa,
    ) {
        Ok(cmd) => cmd,
        Err(reason) => {
            let status = refresh_status();
            return CliActionResult {
                outcome: CliActionOutcomeKind::Failed,
                manual_command: None,
                message: Some(reason),
                status,
            };
        }
    };

    match run_elevated(&shell_cmd) {
        ElevatedExecResult::Canceled => {
            let refreshed = refresh_status();
            CliActionResult {
                outcome: CliActionOutcomeKind::AuthCanceled,
                status: refreshed,
                manual_command: None,
                message: None,
            }
        }
        ElevatedExecResult::Failed(reason) => {
            let refreshed = refresh_status();
            CliActionResult {
                outcome: CliActionOutcomeKind::Failed,
                status: refreshed,
                manual_command: Some(format_manual_install_command_with_force(
                    link_to_update,
                    sidecar_canonical,
                    force,
                )),
                message: Some(reason),
            }
        }
        ElevatedExecResult::Succeeded => {
            // Re-verify actual CLI status from disk/filesystem BEFORE reporting success.
            let verified_link = points_to_canonical_target(link_to_update, sidecar_canonical);
            let updated = refresh_status();
            if verified_link && updated.status == CliStatusKind::InstalledBundled {
                CliActionResult {
                    outcome: success_outcome,
                    status: updated,
                    manual_command: None,
                    message: None,
                }
            } else {
                CliActionResult {
                    outcome: CliActionOutcomeKind::Failed,
                    status: updated,
                    manual_command: Some(format_manual_install_command_with_force(
                        link_to_update,
                        sidecar_canonical,
                        force,
                    )),
                    message: Some(format!(
                        "Administrator authorization completed, but {} could not be verified on disk.",
                        link_to_update.display()
                    )),
                }
            }
        }
    }
}

#[cfg(test)]
pub fn install_cli_with_runner<F>(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    is_admin_user: bool,
    options: CliInstallOptions,
    run_elevated: F,
) -> CliActionResult
where
    F: FnOnce(&str) -> ElevatedExecResult,
{
    install_cli_with_runner_and_policy(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        home,
        is_admin_user,
        options,
        allow_elevated_override_path(),
        run_elevated,
    )
}

#[cfg(test)]
pub fn install_cli_with_runner_and_policy<F>(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    is_admin_user: bool,
    options: CliInstallOptions,
    allow_override_for_qa: bool,
    run_elevated: F,
) -> CliActionResult
where
    F: FnOnce(&str) -> ElevatedExecResult,
{
    let user_managed_root = managed_cli_root_dir_for_home(home);
    let global_managed_root = global_managed_cli_root_dir();
    let global_policy = GlobalRootOwnershipPolicy::strict_root();
    let receipt = load_cli_install_receipt();
    let global_receipt = load_global_cli_install_receipt_with_policy(&global_managed_root, &global_policy)
        .ok()
        .flatten();
    install_cli_with_roots_and_runner(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        home,
        user_managed_root.as_deref(),
        Some(global_managed_root.as_path()),
        &global_policy,
        receipt.as_ref(),
        global_receipt.as_ref(),
        is_admin_user,
        options,
        allow_override_for_qa,
        run_elevated,
    )
}

#[allow(clippy::too_many_arguments)]
#[cfg(test)]
pub(crate) fn install_cli_with_roots_and_runner<F>(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    user_managed_root: Option<&Path>,
    global_managed_root: Option<&Path>,
    global_ownership_policy: &GlobalRootOwnershipPolicy,
    receipt: Option<&CliInstallReceipt>,
    global_receipt: Option<&CliInstallReceipt>,
    is_admin_user: bool,
    options: CliInstallOptions,
    allow_override_for_qa: bool,
    run_elevated: F,
) -> CliActionResult
where
    F: FnOnce(&str) -> ElevatedExecResult,
{
    install_cli_with_roots_receipt_path_and_runner(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        home,
        user_managed_root,
        global_managed_root,
        global_ownership_policy,
        receipt,
        global_receipt,
        None,
        is_admin_user,
        options,
        allow_override_for_qa,
        run_elevated,
    )
}

#[allow(clippy::too_many_arguments)]
fn perform_elevated_global_reconcile<F>(
    active_link: &Path,
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    user_managed_root: Option<&Path>,
    global_managed_root: &Path,
    global_ownership_policy: &GlobalRootOwnershipPolicy,
    receipt: Option<&CliInstallReceipt>,
    global_receipt: Option<&CliInstallReceipt>,
    is_admin_user: bool,
    allow_override_for_qa: bool,
    run_elevated: F,
) -> CliActionResult
where
    F: FnOnce(&str) -> ElevatedExecResult,
{
    let refresh_status = || {
        let refreshed_global_receipt =
            load_global_cli_install_receipt_with_policy(global_managed_root, global_ownership_policy)
                .ok()
                .flatten();
        inspect_cli_status_with_roots(
            target_link,
            sidecar_bin,
            path_dirs,
            extra_dirs,
            home,
            user_managed_root,
            Some(global_managed_root),
            global_ownership_policy,
            receipt,
            refreshed_global_receipt.as_ref().or(global_receipt),
            is_admin_user,
            true,
        )
    };

    if !is_admin_user {
        let status = refresh_status();
        return CliActionResult {
            outcome: CliActionOutcomeKind::PermissionDenied,
            manual_command: None,
            message: Some(
                "This macOS account does not have administrator privileges to recover global CLI metadata."
                    .to_owned(),
            ),
            status,
        };
    }

    let shell_cmd = match build_elevated_global_cli_reconcile_shell_command(
        active_link,
        global_managed_root,
        global_ownership_policy,
        allow_override_for_qa,
    ) {
        Ok(cmd) => cmd,
        Err(reason) => {
            let status = refresh_status();
            return CliActionResult {
                outcome: CliActionOutcomeKind::Failed,
                manual_command: None,
                message: Some(reason),
                status,
            };
        }
    };

    match run_elevated(&shell_cmd) {
        ElevatedExecResult::Canceled => CliActionResult {
            outcome: CliActionOutcomeKind::AuthCanceled,
            status: refresh_status(),
            manual_command: None,
            message: None,
        },
        ElevatedExecResult::Failed(reason) => CliActionResult {
            outcome: CliActionOutcomeKind::Failed,
            status: refresh_status(),
            manual_command: None,
            message: Some(reason),
        },
        ElevatedExecResult::Succeeded => {
            let updated = refresh_status();
            if updated.status == CliStatusKind::InstalledStandalone
                && !global_managed_metadata_needs_recovery(
                    global_managed_root,
                    active_link,
                    global_ownership_policy,
                )
            {
                CliActionResult {
                    outcome: CliActionOutcomeKind::Repaired,
                    status: updated,
                    manual_command: None,
                    message: None,
                }
            } else {
                CliActionResult {
                    outcome: CliActionOutcomeKind::Failed,
                    status: updated,
                    manual_command: None,
                    message: Some(format!(
                        "Administrator authorization completed, but global CLI metadata for {} could not be verified.",
                        active_link.display()
                    )),
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn install_cli_with_roots_receipt_path_and_runner<F>(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    user_managed_root: Option<&Path>,
    global_managed_root: Option<&Path>,
    global_ownership_policy: &GlobalRootOwnershipPolicy,
    receipt: Option<&CliInstallReceipt>,
    global_receipt: Option<&CliInstallReceipt>,
    user_receipt_path_to_save: Option<&Path>,
    is_admin_user: bool,
    options: CliInstallOptions,
    allow_override_for_qa: bool,
    run_elevated: F,
) -> CliActionResult
where
    F: FnOnce(&str) -> ElevatedExecResult,
{
    let save_receipt_under_lock = |link_path: &Path, target_path: &Path| {
        if let Some(rpath) = user_receipt_path_to_save {
            let _ = save_cli_install_receipt_to_path(rpath, link_path, target_path);
        }
    };

    let refresh_status = || {
        let refreshed_user_receipt = user_receipt_path_to_save
            .and_then(load_cli_install_receipt_from_path);
        let refreshed_global_receipt = global_managed_root.and_then(|gr| {
            load_global_cli_install_receipt_with_policy(gr, global_ownership_policy)
                .ok()
                .flatten()
        });
        inspect_cli_status_with_roots_and_receipt_path(
            target_link,
            sidecar_bin,
            path_dirs,
            extra_dirs,
            home,
            user_managed_root,
            global_managed_root,
            global_ownership_policy,
            refreshed_user_receipt.as_ref().or(receipt),
            refreshed_global_receipt.as_ref().or(global_receipt),
            user_receipt_path_to_save,
            is_admin_user,
            true,
        )
    };

    let acquire_scope_lock_fail_closed = |scope: CliInstallScope| -> Result<Option<ScopeFileLock>, ScopeLockError> {
        match scope {
            CliInstallScope::User => match user_managed_root {
                Some(umr) => {
                    let lock = ScopeFileLock::acquire_checked(umr, None)?;
                    recover_pending_external_swap_locked(umr);
                    let published = find_published_user_standalone_link(
                        umr,
                        target_link,
                        path_dirs,
                        extra_dirs,
                        home,
                        global_managed_root,
                    );
                    reconcile_user_managed_scope_full(
                        umr,
                        published.as_deref(),
                        user_receipt_path_to_save,
                        user_receipt_path_to_save.is_some(),
                        true,
                    );
                    Ok(Some(lock))
                }
                None => {
                    #[cfg(test)]
                    {
                        Ok(None)
                    }
                    #[cfg(not(test))]
                    {
                        Err(ScopeLockError::other(
                            "Could not determine user-scope managed CLI directory for scope lock.",
                        ))
                    }
                }
            },
            CliInstallScope::Global => match global_managed_root {
                Some(gmr) => ScopeFileLock::acquire_checked(gmr, Some(global_ownership_policy)).map(Some),
                None => {
                    #[cfg(test)]
                    {
                        Ok(None)
                    }
                    #[cfg(not(test))]
                    {
                        Err(ScopeLockError::other(
                            "Could not determine global-scope managed CLI directory for scope lock.",
                        ))
                    }
                }
            },
        }
    };

    let lock_failure_result = |err: ScopeLockError,
                               link_path: &Path,
                               sidecar_canonical: Option<&Path>,
                               force: bool,
                               status: CliStatus|
     -> CliActionResult {
        if err.permission_denied {
            CliActionResult {
                outcome: CliActionOutcomeKind::PermissionDenied,
                manual_command: sidecar_canonical
                    .map(|sc| format_manual_install_command_with_force(link_path, sc, force)),
                message: Some(err.message),
                status,
            }
        } else {
            CliActionResult {
                outcome: CliActionOutcomeKind::Failed,
                manual_command: None,
                message: Some(err.message),
                status,
            }
        }
    };

    // User-scope install (~/.local/bin/alibai) is strictly gated on PATH confirmation and
    // serialized fail-closed on the user scope lock BEFORE inspecting/mutating the slot!
    if options.user_scope {
        let _user_lock = match acquire_scope_lock_fail_closed(CliInstallScope::User) {
            Ok(lock) => lock,
            Err(err) => {
                let status = refresh_status();
                let sidecar_canon = status.bundled_path.as_deref().map(PathBuf::from);
                return lock_failure_result(err, target_link, sidecar_canon.as_deref(), false, status);
            }
        };
        let locked = refresh_status();
        let Some(bundled_str) = locked.bundled_path.clone() else {
            return CliActionResult {
                outcome: CliActionOutcomeKind::SidecarMissing,
                message: locked.error.clone(),
                manual_command: None,
                status: locked,
            };
        };
        let sidecar_canonical = PathBuf::from(&bundled_str);

        if locked.status != CliStatusKind::NotInstalled {
            return CliActionResult {
                outcome: if is_app_managed_status(locked.status) {
                    CliActionOutcomeKind::AlreadyInstalled
                } else {
                    CliActionOutcomeKind::ExistingCommandFound
                },
                status: locked,
                manual_command: None,
                message: None,
            };
        }
        let Some(user_link) = detect_user_scope_option(
            target_link,
            path_dirs,
            home,
            Some(&sidecar_canonical),
        ) else {
            return CliActionResult {
                outcome: CliActionOutcomeKind::Failed,
                status: locked,
                manual_command: None,
                message: Some(
                    "~/.local/bin is not currently on PATH or is not writable.".to_owned(),
                ),
            };
        };
        if fs::symlink_metadata(&user_link).is_ok() {
            return CliActionResult {
                outcome: CliActionOutcomeKind::ExistingCommandFound,
                status: refresh_status(),
                manual_command: None,
                message: Some(format!(
                    "Existing entry appeared at {} while acquiring lock; refusing to overwrite.",
                    user_link.display()
                )),
            };
        }
        if let Err(err) = ensure_parent_and_create_symlink(&sidecar_canonical, &user_link) {
            return handle_link_error(err, &user_link, &sidecar_canonical, locked, false);
        }
        let verified = points_to_canonical_target(&user_link, &sidecar_canonical);
        if verified {
            save_receipt_under_lock(&user_link, &sidecar_canonical);
        }
        let updated = refresh_status();
        if verified && updated.status == CliStatusKind::InstalledBundled {
            return CliActionResult {
                outcome: CliActionOutcomeKind::Installed,
                status: updated,
                manual_command: None,
                message: None,
            };
        }
        return CliActionResult {
            outcome: CliActionOutcomeKind::Failed,
            status: updated,
            manual_command: None,
            message: Some(format!(
                "Created link at {}, but it could not be verified on PATH.",
                user_link.display()
            )),
        };
    }

    // ALWAYS require a valid executable bundled sidecar + version probe before writing any symlink,
    // EXCEPT for explicit standalone metadata-recovery-only requests, which MUST NEVER fall through
    // to bundled CLI installation or overwrite the currently verified standalone CLI & link!
    let initial = refresh_status();

    if options.metadata_recovery_only {
        if initial.status != CliStatusKind::InstalledStandalone {
            return CliActionResult {
                outcome: CliActionOutcomeKind::Failed,
                status: initial,
                manual_command: None,
                message: Some(
                    "No active standalone CLI installation is available for metadata recovery."
                        .to_owned(),
                ),
            };
        }

        let link_to_update = PathBuf::from(&initial.link_path);
        let link_scope = classify_cli_link_scope(&link_to_update, home, global_managed_root);
        if link_scope == CliInstallScope::Global {
            let Some(gmr) = global_managed_root else {
                return CliActionResult {
                    outcome: CliActionOutcomeKind::Failed,
                    status: initial,
                    manual_command: None,
                    message: Some(
                        "Global standalone CLI directory is unavailable for metadata recovery."
                            .to_owned(),
                    ),
                };
            };
            if !global_managed_metadata_needs_recovery(
                gmr,
                &link_to_update,
                global_ownership_policy,
            ) {
                return CliActionResult {
                    outcome: CliActionOutcomeKind::AlreadyInstalled,
                    status: initial,
                    manual_command: None,
                    message: None,
                };
            }
            if !is_admin_user {
                return CliActionResult {
                    outcome: CliActionOutcomeKind::PermissionDenied,
                    status: initial,
                    manual_command: None,
                    message: Some(
                        "This macOS account does not have administrator privileges to recover global standalone CLI metadata."
                            .to_owned(),
                    ),
                };
            }
            if !options.elevate {
                return CliActionResult {
                    outcome: CliActionOutcomeKind::PermissionDenied,
                    status: initial,
                    manual_command: None,
                    message: Some(
                        "Administrator permission is required to recover global standalone CLI metadata."
                            .to_owned(),
                    ),
                };
            }
            return perform_elevated_global_reconcile(
                &link_to_update,
                target_link,
                sidecar_bin,
                path_dirs,
                extra_dirs,
                home,
                user_managed_root,
                gmr,
                global_ownership_policy,
                receipt,
                global_receipt,
                is_admin_user,
                allow_override_for_qa,
                run_elevated,
            );
        }

        let Some(umr) = user_managed_root else {
            return CliActionResult {
                outcome: CliActionOutcomeKind::Failed,
                status: initial,
                manual_command: None,
                message: Some(
                    "User standalone CLI directory is unavailable for metadata recovery."
                        .to_owned(),
                ),
            };
        };
        if !user_managed_metadata_needs_recovery(
            umr,
            &link_to_update,
            user_receipt_path_to_save,
        ) {
            return CliActionResult {
                outcome: CliActionOutcomeKind::AlreadyInstalled,
                status: initial,
                manual_command: None,
                message: None,
            };
        }
        let _scope_lock = match acquire_scope_lock_fail_closed(CliInstallScope::User) {
            Ok(lock) => lock,
            Err(err) => {
                return lock_failure_result(err, &link_to_update, None, true, initial);
            }
        };
        let updated = refresh_status();
        if updated.status == CliStatusKind::InstalledStandalone && !updated.metadata_needs_recovery
        {
            return CliActionResult {
                outcome: CliActionOutcomeKind::Repaired,
                status: updated,
                manual_command: None,
                message: None,
            };
        }
        return CliActionResult {
            outcome: CliActionOutcomeKind::Failed,
            status: updated,
            manual_command: None,
            message: Some(format!(
                "Could not verify recovered standalone CLI metadata for {}.",
                link_to_update.display()
            )),
        };
    }

    let Some(bundled_str) = initial.bundled_path.clone() else {
        return CliActionResult {
            outcome: CliActionOutcomeKind::SidecarMissing,
            message: initial.error.clone(),
            manual_command: None,
            status: initial,
        };
    };
    let sidecar_canonical = PathBuf::from(&bundled_str);

    match initial.status {
        CliStatusKind::InstalledBundled | CliStatusKind::InstalledStandalone => {
            if !options.replace_existing && !options.repair_only {
                return CliActionResult {
                    outcome: CliActionOutcomeKind::AlreadyInstalled,
                    status: initial,
                    manual_command: None,
                    message: None,
                };
            }
            let link_to_update = PathBuf::from(&initial.link_path);
            let link_scope = classify_cli_link_scope(&link_to_update, home, global_managed_root);

            // Post-flip standalone metadata recovery via `repair_only`: if a published standalone
            // CLI is already live & verified but missing/stale `state.json` or `receipt.json`,
            // recover both metadata files without downgrading to the bundled CLI!
            if initial.status == CliStatusKind::InstalledStandalone
                && options.repair_only
                && !options.replace_existing
            {
                if link_scope == CliInstallScope::Global {
                    if let Some(gmr) = global_managed_root {
                        if global_managed_metadata_needs_recovery(
                            gmr,
                            &link_to_update,
                            global_ownership_policy,
                        ) {
                            if !is_admin_user {
                                return CliActionResult {
                                    outcome: CliActionOutcomeKind::PermissionDenied,
                                    status: initial,
                                    manual_command: None,
                                    message: Some(
                                        "This macOS account does not have administrator privileges to recover global standalone CLI metadata."
                                            .to_owned(),
                                    ),
                                };
                            }
                            if !options.elevate {
                                return CliActionResult {
                                    outcome: CliActionOutcomeKind::PermissionDenied,
                                    status: initial,
                                    manual_command: None,
                                    message: Some(
                                        "Administrator permission is required to recover global standalone CLI metadata."
                                            .to_owned(),
                                    ),
                                };
                            }
                            return perform_elevated_global_reconcile(
                                &link_to_update,
                                target_link,
                                sidecar_bin,
                                path_dirs,
                                extra_dirs,
                                home,
                                user_managed_root,
                                gmr,
                                global_ownership_policy,
                                receipt,
                                global_receipt,
                                is_admin_user,
                                allow_override_for_qa,
                                run_elevated,
                            );
                        }
                    }
                } else if let Some(umr) = user_managed_root {
                    if user_managed_metadata_needs_recovery(
                        umr,
                        &link_to_update,
                        user_receipt_path_to_save,
                    ) {
                        let _scope_lock = match acquire_scope_lock_fail_closed(CliInstallScope::User)
                        {
                            Ok(lock) => lock,
                            Err(err) => {
                                return lock_failure_result(
                                    err,
                                    &link_to_update,
                                    Some(&sidecar_canonical),
                                    true,
                                    initial,
                                );
                            }
                        };
                        let updated = refresh_status();
                        if updated.status == CliStatusKind::InstalledStandalone
                            && !updated.metadata_needs_recovery
                        {
                            return CliActionResult {
                                outcome: CliActionOutcomeKind::Repaired,
                                status: updated,
                                manual_command: None,
                                message: None,
                            };
                        }
                        return CliActionResult {
                            outcome: CliActionOutcomeKind::Failed,
                            status: updated,
                            manual_command: None,
                            message: Some(format!(
                                "Could not verify recovered standalone CLI metadata for {}.",
                                link_to_update.display()
                            )),
                        };
                    }
                }
            }

            let success_outcome = if options.repair_only {
                CliActionOutcomeKind::Repaired
            } else {
                CliActionOutcomeKind::Installed
            };
            if options.elevate {
                return perform_elevated_link(
                    &link_to_update,
                    &sidecar_canonical,
                    target_link,
                    sidecar_bin,
                    path_dirs,
                    extra_dirs,
                    home,
                    user_managed_root,
                    global_managed_root,
                    global_ownership_policy,
                    receipt,
                    global_receipt,
                    is_admin_user,
                    true,
                    allow_override_for_qa,
                    success_outcome,
                    run_elevated,
                );
            }

            // Fail-closed: acquire the exact scope lock for `link_to_update` BEFORE mutating!
            let _scope_lock = match acquire_scope_lock_fail_closed(link_scope) {
                Ok(lock) => lock,
                Err(err) => {
                    return lock_failure_result(
                        err,
                        &link_to_update,
                        Some(&sidecar_canonical),
                        true,
                        initial,
                    );
                }
            };

            // Post-lock re-verification: prove slot ownership STILL belongs to the app after
            // waiting for the lock (blocks overwriting a slot replaced by third-party CLI!).
            let locked = refresh_status();
            let locked_link = PathBuf::from(&locked.link_path);
            let slot_still_app_owned = matches!(
                locked.status,
                CliStatusKind::InstalledBundled
                    | CliStatusKind::InstalledStandalone
                    | CliStatusKind::BrokenSymlink
            ) && paths_refer_to_same_slot(&locked_link, &link_to_update)
                && classify_cli_link_scope(&locked_link, home, global_managed_root) == link_scope;
            if !slot_still_app_owned {
                return CliActionResult {
                    outcome: if matches!(
                        locked.status,
                        CliStatusKind::ExistingNpm | CliStatusKind::ExistingOther
                    ) {
                        CliActionOutcomeKind::ExistingCommandFound
                    } else {
                        CliActionOutcomeKind::Failed
                    },
                    status: locked,
                    manual_command: None,
                    message: Some(format!(
                        "CLI slot {} changed while waiting for lock; refusing to overwrite.",
                        link_to_update.display()
                    )),
                };
            }

            if let Err(err) = replace_symlink_atomic(&sidecar_canonical, &link_to_update) {
                return handle_link_error(err, &link_to_update, &sidecar_canonical, locked, true);
            }
            save_receipt_under_lock(&link_to_update, &sidecar_canonical);
            let updated = refresh_status();
            CliActionResult {
                outcome: success_outcome,
                status: updated,
                manual_command: None,
                message: None,
            }
        }
        CliStatusKind::BrokenSymlink => {
            let broken_link = PathBuf::from(&initial.link_path);
            if !options.replace_existing && !options.repair_only {
                return CliActionResult {
                    outcome: CliActionOutcomeKind::ExistingCommandFound,
                    status: initial,
                    manual_command: None,
                    message: None,
                };
            }
            if options.elevate {
                return perform_elevated_link(
                    &broken_link,
                    &sidecar_canonical,
                    target_link,
                    sidecar_bin,
                    path_dirs,
                    extra_dirs,
                    home,
                    user_managed_root,
                    global_managed_root,
                    global_ownership_policy,
                    receipt,
                    global_receipt,
                    is_admin_user,
                    true,
                    allow_override_for_qa,
                    CliActionOutcomeKind::Repaired,
                    run_elevated,
                );
            }

            let link_scope = classify_cli_link_scope(&broken_link, home, global_managed_root);
            let _scope_lock = match acquire_scope_lock_fail_closed(link_scope) {
                Ok(lock) => lock,
                Err(err) => {
                    return lock_failure_result(
                        err,
                        &broken_link,
                        Some(&sidecar_canonical),
                        true,
                        initial,
                    );
                }
            };

            // Post-lock re-verification: prove slot is STILL an app-owned/broken app symlink!
            let locked = refresh_status();
            let locked_link = PathBuf::from(&locked.link_path);
            let slot_still_repairable = matches!(
                locked.status,
                CliStatusKind::BrokenSymlink
                    | CliStatusKind::InstalledBundled
                    | CliStatusKind::InstalledStandalone
            ) && paths_refer_to_same_slot(&locked_link, &broken_link)
                && classify_cli_link_scope(&locked_link, home, global_managed_root) == link_scope;
            if !slot_still_repairable {
                return CliActionResult {
                    outcome: if matches!(
                        locked.status,
                        CliStatusKind::ExistingNpm | CliStatusKind::ExistingOther
                    ) {
                        CliActionOutcomeKind::ExistingCommandFound
                    } else {
                        CliActionOutcomeKind::Failed
                    },
                    status: locked,
                    manual_command: None,
                    message: Some(format!(
                        "CLI slot {} changed while waiting for lock; refusing to overwrite.",
                        broken_link.display()
                    )),
                };
            }

            if let Err(err) = replace_symlink_atomic(&sidecar_canonical, &broken_link) {
                return handle_link_error(err, &broken_link, &sidecar_canonical, locked, true);
            }
            save_receipt_under_lock(&broken_link, &sidecar_canonical);
            let updated = refresh_status();
            CliActionResult {
                outcome: CliActionOutcomeKind::Repaired,
                status: updated,
                manual_command: None,
                message: None,
            }
        }
        CliStatusKind::ExistingNpm | CliStatusKind::ExistingOther => {
            if !options.replace_existing {
                return CliActionResult {
                    outcome: CliActionOutcomeKind::ExistingCommandFound,
                    status: initial,
                    manual_command: None,
                    message: None,
                };
            }
            // SAFETY: Never silently delete or shadow an existing CLI in a higher-precedence
            // PATH directory (e.g. /opt/homebrew/bin or ~/.nvm/...).
            if initial.path_conflict || !initial.can_replace_directly {
                return CliActionResult {
                    outcome: CliActionOutcomeKind::PathConflict,
                    manual_command: Some(NPM_UNINSTALL_COMMAND.to_owned()),
                    message: Some(format!(
                        "Existing CLI at {} takes precedence over {} on PATH.",
                        initial.link_path,
                        target_link.display()
                    )),
                    status: initial,
                };
            }
            if options.elevate {
                return perform_elevated_link(
                    target_link,
                    &sidecar_canonical,
                    target_link,
                    sidecar_bin,
                    path_dirs,
                    extra_dirs,
                    home,
                    user_managed_root,
                    global_managed_root,
                    global_ownership_policy,
                    receipt,
                    global_receipt,
                    is_admin_user,
                    true,
                    allow_override_for_qa,
                    CliActionOutcomeKind::Switched,
                    run_elevated,
                );
            }

            let target_scope = classify_cli_link_scope(target_link, home, global_managed_root);
            let _scope_lock = match acquire_scope_lock_fail_closed(target_scope) {
                Ok(lock) => lock,
                Err(err) => {
                    return lock_failure_result(
                        err,
                        target_link,
                        Some(&sidecar_canonical),
                        true,
                        initial,
                    );
                }
            };

            // Post-lock re-verification: ensure no path conflict appeared while waiting for lock.
            let locked = refresh_status();
            if locked.path_conflict
                || !locked.can_replace_directly
                || !paths_refer_to_same_slot(Path::new(&locked.link_path), target_link)
            {
                return CliActionResult {
                    outcome: if locked.path_conflict {
                        CliActionOutcomeKind::PathConflict
                    } else {
                        CliActionOutcomeKind::Failed
                    },
                    status: locked,
                    manual_command: None,
                    message: Some(format!(
                        "CLI slot {} changed while waiting for lock; refusing to overwrite.",
                        target_link.display()
                    )),
                };
            }

            if let Err(err) = replace_symlink_atomic(&sidecar_canonical, target_link) {
                return handle_link_error(err, target_link, &sidecar_canonical, locked, true);
            }
            save_receipt_under_lock(target_link, &sidecar_canonical);
            let updated = refresh_status();
            CliActionResult {
                outcome: CliActionOutcomeKind::Switched,
                status: updated,
                manual_command: None,
                message: None,
            }
        }
        CliStatusKind::NotInstalled => {
            if options.elevate {
                return perform_elevated_link(
                    target_link,
                    &sidecar_canonical,
                    target_link,
                    sidecar_bin,
                    path_dirs,
                    extra_dirs,
                    home,
                    user_managed_root,
                    global_managed_root,
                    global_ownership_policy,
                    receipt,
                    global_receipt,
                    is_admin_user,
                    false,
                    allow_override_for_qa,
                    CliActionOutcomeKind::Installed,
                    run_elevated,
                );
            }

            let target_scope = classify_cli_link_scope(target_link, home, global_managed_root);
            let _scope_lock = match acquire_scope_lock_fail_closed(target_scope) {
                Ok(lock) => lock,
                Err(err) => {
                    return lock_failure_result(
                        err,
                        target_link,
                        Some(&sidecar_canonical),
                        false,
                        initial,
                    );
                }
            };

            // Post-lock re-verification: ensure slot is STILL NotInstalled and absent on disk!
            let locked = refresh_status();
            if locked.status != CliStatusKind::NotInstalled
                || fs::symlink_metadata(target_link).is_ok()
            {
                return CliActionResult {
                    outcome: if is_app_managed_status(locked.status) {
                        CliActionOutcomeKind::AlreadyInstalled
                    } else {
                        CliActionOutcomeKind::ExistingCommandFound
                    },
                    status: locked,
                    manual_command: None,
                    message: Some(format!(
                        "CLI slot {} changed while waiting for lock; refusing to overwrite.",
                        target_link.display()
                    )),
                };
            }

            if let Err(err) = ensure_parent_and_create_symlink(&sidecar_canonical, target_link) {
                return handle_link_error(err, target_link, &sidecar_canonical, locked, false);
            }
            save_receipt_under_lock(target_link, &sidecar_canonical);
            let updated = refresh_status();
            CliActionResult {
                outcome: CliActionOutcomeKind::Installed,
                status: updated,
                manual_command: None,
                message: None,
            }
        }
        CliStatusKind::SidecarMissing => CliActionResult {
            outcome: CliActionOutcomeKind::SidecarMissing,
            message: initial.error.clone(),
            manual_command: None,
            status: initial,
        },
    }
}

#[cfg(test)]
pub fn install_or_switch_cli(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    replace_existing: bool,
    repair_only: bool,
    _probe_versions: bool,
) -> CliActionResult {
    let home = current_home_dir();
    install_cli_with_runner(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        home.as_deref(),
        current_user_is_admin(),
        CliInstallOptions {
            replace_existing,
            repair_only,
            metadata_recovery_only: false,
            elevate: false,
            user_scope: false,
        },
        run_elevated_macos_install,
    )
}

fn ensure_parent_and_create_symlink(target: &Path, link_path: &Path) -> std::io::Result<()> {
    if let Some(parent) = link_path.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent)?;
        }
    }
    create_symlink(target, link_path)
}

/// Atomically replaces `link_path` with a symlink to `target` by creating a sibling
/// temporary symlink and renaming it over `link_path`. If symlink creation or rename fails,
/// any pre-existing file/symlink at `link_path` stays completely untouched.
pub(crate) fn replace_symlink_atomic(target: &Path, link_path: &Path) -> std::io::Result<()> {
    let parent = link_path
        .parent()
        .ok_or_else(|| std::io::Error::new(ErrorKind::InvalidInput, "Link path has no parent"))?;
    if !parent.exists() {
        fs::create_dir_all(parent)?;
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_link = parent.join(format!(
        ".alibai-link-tmp-{}-{nanos}",
        std::process::id()
    ));

    create_symlink(target, &tmp_link)?;
    if let Err(err) = fs::rename(&tmp_link, link_path) {
        let _ = fs::remove_file(&tmp_link);
        return Err(err);
    }
    Ok(())
}

fn handle_link_error(
    err: std::io::Error,
    link_path: &Path,
    sidecar_canonical: &Path,
    status: CliStatus,
    force: bool,
) -> CliActionResult {
    if err.kind() == ErrorKind::PermissionDenied {
        let manual = format_manual_install_command_with_force(link_path, sidecar_canonical, force);
        CliActionResult {
            outcome: CliActionOutcomeKind::PermissionDenied,
            manual_command: Some(manual),
            message: Some(format!(
                "Permission denied writing to {}.",
                link_path.display()
            )),
            status,
        }
    } else {
        CliActionResult {
            outcome: CliActionOutcomeKind::Failed,
            manual_command: None,
            message: Some(format!(
                "Failed to link {} -> {}: {err}",
                link_path.display(),
                sidecar_canonical.display()
            )),
            status,
        }
    }
}

#[cfg(test)]
pub fn inspect_and_install(
    target_link: &Path,
    sidecar_bin: &Path,
    path_dirs: &[PathBuf],
    include_standard_dirs: bool,
) -> InstallOutcome {
    let sidecar_canonical = match validate_bundled_sidecar(Some(sidecar_bin), true) {
        Ok((path, _)) => path,
        Err(reason) => return InstallOutcome::SidecarMissing { reason },
    };

    let search_dirs = collect_search_dirs(path_dirs, include_standard_dirs);

    for dir in &search_dirs {
        let candidate = dir.join("alibai");
        if fs::symlink_metadata(&candidate).is_err() {
            continue;
        }
        if points_to_canonical_target(&candidate, &sidecar_canonical) {
            return InstallOutcome::AlreadyInstalled {
                link_path: candidate,
            };
        }
        return InstallOutcome::ExistingCommandFound {
            resolved_target: describe_existing_target(&candidate),
            existing_path: candidate,
        };
    }

    if fs::symlink_metadata(target_link).is_ok() {
        if points_to_canonical_target(target_link, &sidecar_canonical) {
            return InstallOutcome::AlreadyInstalled {
                link_path: target_link.to_path_buf(),
            };
        }
        return InstallOutcome::ExistingCommandFound {
            resolved_target: describe_existing_target(target_link),
            existing_path: target_link.to_path_buf(),
        };
    }

    if let Some(parent) = target_link.parent() {
        if !parent.exists() {
            if let Err(err) = fs::create_dir_all(parent) {
                if err.kind() == ErrorKind::PermissionDenied {
                    return InstallOutcome::PermissionDenied {
                        manual_command: format_manual_install_command(
                            target_link,
                            &sidecar_canonical,
                        ),
                        link_path: target_link.to_path_buf(),
                        target: sidecar_canonical,
                    };
                }
                return InstallOutcome::Failed {
                    message: format!("Failed to create {}: {err}", parent.display()),
                };
            }
        }
    }

    match create_symlink(&sidecar_canonical, target_link) {
        Ok(()) => InstallOutcome::Installed {
            link_path: target_link.to_path_buf(),
            target: sidecar_canonical,
        },
        Err(err) if err.kind() == ErrorKind::PermissionDenied => InstallOutcome::PermissionDenied {
            manual_command: format_manual_install_command(target_link, &sidecar_canonical),
            link_path: target_link.to_path_buf(),
            target: sidecar_canonical,
        },
        Err(err) => InstallOutcome::Failed {
            message: format!(
                "Failed to create symlink at {}: {err}",
                target_link.display()
            ),
        },
    }
}

#[cfg(unix)]
fn create_symlink(target: &Path, link_path: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link_path)
}

#[cfg(not(unix))]
fn create_symlink(_target: &Path, _link_path: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(
        ErrorKind::Unsupported,
        "Symlink installation is only supported on Unix systems.",
    ))
}

pub fn current_path_dirs() -> Vec<PathBuf> {
    std::env::var_os("PATH")
        .map(|raw| std::env::split_paths(&raw).collect())
        .unwrap_or_default()
}

pub fn inspect_current_cli_status(probe_versions: bool) -> CliStatus {
    let target_link = configured_target_link_path();
    let path_dirs = current_path_dirs();
    let extra_dirs = configured_extra_search_dirs();
    let sidecar = resolve_sidecar_path().ok();
    inspect_cli_status(
        &target_link,
        sidecar.as_deref(),
        &path_dirs,
        &extra_dirs,
        probe_versions,
    )
}

pub fn install_current_cli_with_options(options: CliInstallOptions) -> CliActionResult {
    let target_link = configured_target_link_path();
    let path_dirs = current_path_dirs();
    let extra_dirs = configured_extra_search_dirs();
    let sidecar = resolve_sidecar_path().ok();
    let home = current_home_dir();
    let user_managed_root = managed_cli_root_dir_for_home(home.as_deref());
    let global_managed_root = global_managed_cli_root_dir();
    let global_policy = GlobalRootOwnershipPolicy::strict_root();
    let receipt_path = cli_install_receipt_path();
    let receipt = receipt_path
        .as_deref()
        .and_then(load_cli_install_receipt_from_path);
    let global_receipt =
        load_global_cli_install_receipt_with_policy(&global_managed_root, &global_policy)
            .ok()
            .flatten();
    let is_admin_user = current_user_is_admin();
    install_cli_with_roots_receipt_path_and_runner(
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
        is_admin_user,
        options,
        allow_elevated_override_path(),
        run_elevated_macos_install,
    )
}

#[cfg(test)]
pub fn uninstall_cli(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    probe_versions: bool,
) -> CliUninstallResult {
    uninstall_cli_with_receipt(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        None,
        probe_versions,
    )
}

pub fn format_manual_dir_uninstall_command(dir: &Path) -> String {
    format!("sudo rm -rf {}", shell_quote(dir))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExpectedSymlinkIdentity<'a> {
    pub raw_target: &'a Path,
    pub dev: u64,
    pub ino: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ExpectedReceiptState<'a> {
    Absent,
    Present {
        dev: u64,
        ino: u64,
        sha256: &'a str,
    },
}

pub(crate) struct ElevatedGlobalCliUpdateRequest<'a> {
    pub active_link: &'a Path,
    pub expected_link: ExpectedSymlinkIdentity<'a>,
    pub already_points_to_managed_current: bool,
    pub expected_current: Option<ExpectedSymlinkIdentity<'a>>,
    pub expected_receipt: ExpectedReceiptState<'a>,
    pub expected_active_version: &'a str,
    pub global_managed_root: &'a Path,
    pub staged_archive_path: &'a Path,
    pub expected_archive_dev: u64,
    pub expected_archive_ino: u64,
    pub expected_archive_size: u64,
    pub max_archive_bytes: u64,
    pub expected_archive_sha256: &'a str,
    pub expected_binary_sha256: &'a str,
    pub version_dir_name: &'a str,
    pub version_metadata_json_content: &'a str,
    pub state_json_content: &'a str,
    pub receipt_json_content: &'a str,
    pub unique_suffix: &'a str,
    pub allow_override_for_qa: bool,
    pub ownership_policy: &'a GlobalRootOwnershipPolicy,
}

const ELEVATED_GLOBAL_CLI_UPDATE_PERL: &str = r#"
use strict;
use warnings;
use Errno qw(ENOENT);
use Fcntl qw(:DEFAULT :flock :mode);
use Digest::SHA;
use File::Basename qw(dirname);
use File::Path qw(remove_tree);
use Cwd qw(abs_path);

umask 022;

my (
    $active_link,
    $exp_link_raw,
    $exp_link_dev,
    $exp_link_ino,
    $already_points,
    $exp_cur_raw,
    $exp_cur_dev,
    $exp_cur_ino,
    $exp_rec_mode,
    $exp_rec_dev,
    $exp_rec_ino,
    $exp_rec_sha,
    $exp_active_ver,
    $global_root,
    $enforce_from,
    $expected_uid,
    $chown_root,
    $staged_archive,
    $exp_arch_dev,
    $exp_arch_ino,
    $exp_arch_size,
    $max_arch_bytes,
    $exp_arch_sha,
    $exp_bin_sha,
    $version_name,
    $version_meta_json,
    $state_json,
    $receipt_json,
    $unique_suffix,
    $is_macos
) = @ARGV;

sub fail {
    my ($code, $msg) = @_;
    print STDERR "$msg\n";
    exit($code);
}

my $link_parent    = dirname($active_link);
my $versions_dir   = "$global_root/versions";
my $global_current = "$global_root/current";
my $state_path     = "$global_root/state.json";
my $receipt_path   = "$global_root/receipt.json";
my $lock_path      = "$global_root/.lock";
my $final_ver_dir  = "$versions_dir/$version_name";
my $final_bin      = "$final_ver_dir/bin/alibai";
my $root_stage     = "$global_root/.staging-$unique_suffix";
my $root_archive   = "$root_stage/archive.tar.gz";
my $root_extracted = "$root_stage/extracted";
my $extracted_bin_dir = "$root_extracted/bin";
my $extracted_bin  = "$extracted_bin_dir/alibai";
my $extracted_meta = "$root_extracted/metadata.json";
my $stage_state    = "$root_stage/state.json";
my $stage_receipt  = "$root_stage/receipt.json";
my $tmp_current    = "$global_root/.current-tmp-$unique_suffix";
my $tmp_link       = "$link_parent/.alibai-link-tmp-$unique_suffix";

my $MAX_EXTRACTED_FILES = 512;
my $MAX_EXTRACTED_BYTES = 256 * 1024 * 1024;

my %SAFE_RO_ACL_PERMS = map { $_ => 1 } qw(
    read list search execute readattr readextattr readsecurity
    file_inherit directory_inherit limit_inherit only_inherit
);

sub starts_with_ancestor {
    my ($path, $ancestor) = @_;
    return 1 if $ancestor eq "/";
    return 1 if $path eq $ancestor;
    return ($path =~ /^\Q$ancestor\E\//) ? 1 : 0;
}

sub collect_prefixes {
    my ($path) = @_;
    my @out = ("/");
    my @parts = grep { length($_) > 0 } split(/\//, $path);
    my $acc = "";
    for my $part (@parts) {
        $acc .= "/$part";
        push @out, $acc;
    }
    return @out;
}

sub parse_strict_semver {
    my ($ver) = @_;
    return undef unless defined($ver) && $ver =~ /^(\d+)\.(\d+)\.(\d+)$/;
    return ($1 + 0, $2 + 0, $3 + 0);
}

sub compare_semver {
    my ($a, $b) = @_;
    my @pa = parse_strict_semver($a);
    my @pb = parse_strict_semver($b);
    return undef unless (@pa == 3 && @pb == 3);
    for my $i (0 .. 2) {
        return -1 if $pa[$i] < $pb[$i];
        return  1 if $pa[$i] > $pb[$i];
    }
    return 0;
}

sub check_macos_acl_safe {
    my ($path) = @_;
    return unless $is_macos eq "1";
    open(my $fh, "-|", "/bin/ls", "-ld", "-e", "--", $path)
        or fail(73, "Unsafe global managed CLI directory: failed to inspect macOS ACLs for $path");
    my @raw_lines = <$fh>;
    close($fh)
        or fail(73, "Unsafe global managed CLI directory: macOS ACL inspection failed for $path");
    my @lines = grep { length($_) > 0 } map { s/^\s+|\s+$//gr } @raw_lines;
    fail(73, "Unsafe global managed CLI directory: empty macOS ACL output for $path")
        unless @lines > 0;
    for my $i (1 .. $#lines) {
        my $line = $lines[$i];
        $line =~ /^(\d+):\s+(.+)$/
            or fail(73, "Unsafe global managed CLI directory: unrecognized macOS ACL format on $path");
        my @toks = split(/\s+/, $2);
        fail(73, "Unsafe global managed CLI directory: malformed macOS ACL entry on $path")
            if @toks < 3;
        my $perms_str = pop @toks;
        my $action = pop @toks;
        fail(73, "Unsafe global managed CLI directory: unrecognized macOS ACL action on $path")
            unless ($action eq "allow" || $action eq "deny");
        next if $action eq "deny";
        pop @toks if (@toks > 0 && $toks[-1] eq "inherited");
        my $principal = join(" ", @toks);
        fail(73, "Unsafe global managed CLI directory: missing macOS ACL principal on $path")
            if $principal eq "";
        next if ($expected_uid == 0 && $principal eq "user:root");
        my @perms = split(/,/, $perms_str);
        fail(73, "Unsafe global managed CLI directory: empty macOS ACL permissions on $path")
            unless @perms > 0;
        for my $p (@perms) {
            if (!$SAFE_RO_ACL_PERMS{$p}) {
                fail(73, "Unsafe global managed CLI directory macOS ACL on $path ($principal allow $perms_str)");
            }
        }
    }
}

sub check_posix_and_acl {
    my ($path, $symlink_ok) = @_;
    my @st = lstat($path)
        or fail(73, "Unsafe global managed CLI directory: failed to lstat $path");
    my ($mode, $uid) = ($st[2], $st[4]);
    my $is_link = S_ISLNK($mode);
    fail(73, "Unsafe global managed CLI directory: symlink component at $path")
        if (!$symlink_ok && $is_link);
    if (starts_with_ancestor($path, $enforce_from)) {
        if ($uid != $expected_uid) {
            fail(73, "Unsafe global managed CLI directory ownership on $path (uid $uid != $expected_uid)");
        }
        if (!$is_link && (($mode & 022) != 0)) {
            fail(73, "Unsafe global managed CLI directory permissions on $path");
        }
        check_macos_acl_safe($path);
    }
}

sub verify_dir_chain_safe {
    my ($dir) = @_;
    for my $prefix (collect_prefixes($dir)) {
        my @st = lstat($prefix);
        if (@st) {
            if (S_ISLNK($st[2]) || !S_ISDIR($st[2])) {
                fail(73, "Path component is not a real directory: $prefix");
            }
            check_posix_and_acl($prefix, 0);
        } elsif ($!{ENOENT}) {
            last;
        } else {
            fail(73, "Failed to inspect ancestor directory $prefix: $!");
        }
    }
}

sub verify_all_paths_safe {
    verify_dir_chain_safe($link_parent);
    if (my @lst = lstat($active_link)) {
        if (!S_ISLNK($lst[2])) {
            fail(75, "Target CLI link is not a symlink; refusing to overwrite");
        }
        check_posix_and_acl($active_link, 1);
    }

    verify_dir_chain_safe($global_root);
    if (lstat($global_root)) {
        if (my @vst = lstat($versions_dir)) {
            if (S_ISLNK($vst[2]) || !S_ISDIR($vst[2])) {
                fail(73, "Global managed CLI path is not a real directory: $versions_dir");
            }
            check_posix_and_acl($versions_dir, 0);
        }
        if (my @cst = lstat($global_current)) {
            if (!S_ISLNK($cst[2])) {
                fail(73, "Unsafe global managed CLI directory: current pointer is not a symlink");
            }
            check_posix_and_acl($global_current, 1);
        }
        if (my @kst = lstat($lock_path)) {
            if (S_ISLNK($kst[2]) || !S_ISREG($kst[2])) {
                fail(73, "Unsafe global managed CLI directory: scope lock is not a regular file");
            }
            check_posix_and_acl($lock_path, 0);
        }
        for my $meta_p ($state_path, $receipt_path) {
            if (my @mst = lstat($meta_p)) {
                if (S_ISLNK($mst[2]) || !S_ISREG($mst[2])) {
                    fail(77, "Refusing unsafe metadata file path: $meta_p");
                }
                check_posix_and_acl($meta_p, 0);
            }
        }
        if (my @fvst = lstat($final_ver_dir)) {
            if (S_ISLNK($fvst[2]) || !S_ISDIR($fvst[2])) {
                fail(73, "Global managed CLI path is not a real directory: $final_ver_dir");
            }
            check_posix_and_acl($final_ver_dir, 0);
        }
    }
}

sub read_optional_regular_file {
    my ($path) = @_;
    my $fh;
    return undef unless sysopen($fh, $path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    my @st = stat($fh);
    if (!@st || !S_ISREG($st[2]) || $st[7] > 1048576) {
        close($fh);
        return undef;
    }
    binmode($fh);
    local $/;
    my $data = <$fh>;
    close($fh);
    return $data;
}

sub write_file_atomic_in_dir {
    my ($target, $bytes, $mode, $tmp_dir) = @_;
    my $tmp = "$tmp_dir/.atomic-tmp-" . $$ . "-" . int(rand(1000000));
    unlink($tmp);
    sysopen(my $fh, $tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, $mode)
        or return 0;
    binmode($fh);
    my $len = length($bytes);
    my $off = 0;
    while ($off < $len) {
        my $w = syswrite($fh, $bytes, $len - $off, $off);
        if (!defined($w) || $w <= 0) {
            close($fh);
            unlink($tmp);
            return 0;
        }
        $off += $w;
    }
    close($fh) or do { unlink($tmp); return 0; };
    chmod($mode, $tmp) or do { unlink($tmp); return 0; };
    if ($chown_root eq "1") {
        system("/usr/sbin/chown", "0:0", $tmp) == 0 or do { unlink($tmp); return 0; };
    }
    rename($tmp, $target) or do { unlink($tmp); return 0; };
    return 1;
}

sub resolve_live_current_version {
    my @cst = lstat($global_current);
    return undef unless (@cst && S_ISLNK($cst[2]));
    my $vc = abs_path($versions_dir);
    my $bin = abs_path($global_current);
    return undef unless (defined($vc) && defined($bin));
    my $prefix = "$vc/";
    return undef unless index($bin, $prefix) == 0;
    my $rel = substr($bin, length($prefix));
    return undef unless $rel =~ /^(\d+\.\d+\.\d+)\/bin\/alibai$/;
    my $ver = $1;
    my @bst = lstat($bin);
    return undef unless (@bst && !S_ISLNK($bst[2]) && S_ISREG($bst[2]) && -x $bin);
    return $ver;
}

sub active_link_is_published_to_current {
    my @lst = lstat($active_link);
    return 0 unless (@lst && S_ISLNK($lst[2]));
    my $raw = readlink($active_link);
    return 0 unless (defined($raw) && $raw eq $global_current);
    my $abin = abs_path($active_link);
    my $cbin = abs_path($global_current);
    return (defined($abin) && defined($cbin) && $abin eq $cbin) ? 1 : 0;
}

sub reconcile_global_managed_scope_locked {
    if (opendir(my $gdh, $global_root)) {
        while (my $entry = readdir($gdh)) {
            next unless ($entry =~ /^\.(staging|current-tmp|state\.json\.tmp|receipt\.json\.tmp|atomic-tmp)-/);
            next if ($entry eq ".staging-$unique_suffix" || $entry eq ".current-tmp-$unique_suffix");
            my $p = "$global_root/$entry";
            my @pst = lstat($p);
            next unless @pst;
            if (!S_ISLNK($pst[2]) && S_ISDIR($pst[2])) {
                remove_tree($p, { safe => 0, error => \my $e });
            } else {
                unlink($p);
            }
        }
        closedir($gdh);
    }

    # Ground-truth rule: ONLY reconcile state.json from `current` when the external active link
    # is ACTUALLY published to `$global_current` (never treat an unpublished `current` from an
    # interrupted first transition as active!).
    return unless ($already_points eq "1" && active_link_is_published_to_current());

    my $live_ver = resolve_live_current_version();
    return unless defined($live_ver);
    my $live_meta_path = "$versions_dir/$live_ver/metadata.json";
    my @lmst = lstat($live_meta_path);
    return unless (@lmst && !S_ISLNK($lmst[2]) && S_ISREG($lmst[2]));
    check_posix_and_acl($live_meta_path, 0);
    my $meta_raw = read_optional_regular_file($live_meta_path);
    return unless defined($meta_raw);
    my ($m_ver)  = ($meta_raw =~ /"version"\s*:\s*"(\d+\.\d+\.\d+)"/);
    my ($m_asha) = ($meta_raw =~ /"archiveSha256"\s*:\s*"([0-9a-f]{64})"/);
    my ($m_bsha) = ($meta_raw =~ /"binarySha256"\s*:\s*"([0-9a-f]{64})"/);
    my ($m_ts)   = ($meta_raw =~ /"installedAt"\s*:\s*"([^"\\]+)"/);
    return unless (defined($m_ver) && $m_ver eq $live_ver && defined($m_asha) && defined($m_bsha));
    return if ($m_asha =~ /^0{64}$/ || $m_bsha =~ /^0{64}$/);
    $m_ts = "1970-01-01T00:00:00Z" unless defined($m_ts);

    my $needs_reconcile = 0;
    my @sst = lstat($state_path);
    if (!@sst) {
        $needs_reconcile = 1;
    } elsif (!S_ISLNK($sst[2]) && S_ISREG($sst[2])) {
        my $sraw = read_optional_regular_file($state_path);
        my ($s_ver)  = defined($sraw) ? ($sraw =~ /"version"\s*:\s*"(\d+\.\d+\.\d+)"/) : (undef);
        my ($s_asha) = defined($sraw) ? ($sraw =~ /"sha256"\s*:\s*"([0-9a-f]{64})"/) : (undef);
        my ($s_bsha) = defined($sraw) ? ($sraw =~ /"binarySha256"\s*:\s*"([0-9a-f]{64})"/) : (undef);
        if (!defined($s_ver) || $s_ver ne $live_ver || !defined($s_asha) || $s_asha ne $m_asha || !defined($s_bsha) || $s_bsha ne $m_bsha) {
            $needs_reconcile = 1;
        }
    }
    if ($needs_reconcile) {
        my $reconciled = "{\n  \"version\": \"$m_ver\",\n  \"sha256\": \"$m_asha\",\n  \"binarySha256\": \"$m_bsha\",\n  \"updatedAt\": \"$m_ts\"\n}\n";
        write_file_atomic_in_dir($state_path, $reconciled, 0644, $global_root);
    }
}

sub check_monotonic_upgrade {
    if (defined($exp_active_ver) && $exp_active_ver ne "") {
        my $c = compare_semver($version_name, $exp_active_ver);
        if (!defined($c) || $c <= 0) {
            return "Refusing to downgrade or reinstall older/equal global CLI version $version_name over active $exp_active_ver";
        }
    }
    # Only compare against `$global_current` when the external command is ACTUALLY published to it!
    # During an interrupted first transition (external link still points to bundled CLI while
    # internal `current` points to an unpublished version), `current` is NOT the active CLI.
    if ($already_points eq "1") {
        my $live_ver = resolve_live_current_version();
        if (defined($live_ver)) {
            my $c = compare_semver($version_name, $live_ver);
            if (!defined($c) || $c <= 0) {
                return "Refusing to downgrade or reinstall older/equal global CLI version $version_name over active $live_ver";
            }
            my $live_meta_path = "$versions_dir/$live_ver/metadata.json";
            if (my $mraw = read_optional_regular_file($live_meta_path)) {
                if ($mraw =~ /"version"\s*:\s*"(\d+\.\d+\.\d+)"/) {
                    my $mver = $1;
                    my $mc = compare_semver($version_name, $mver);
                    if (!defined($mc) || $mc <= 0) {
                        return "Refusing to downgrade or reinstall older/equal global CLI version $version_name over active metadata $mver";
                    }
                }
            }
        }
    }
    return undef;
}

sub check_slot_and_receipt_commitment {
    my ($stage_label, $check_receipt) = @_;
    my @lst = lstat($active_link);
    if (!@lst || !S_ISLNK($lst[2])) {
        return "Target CLI link changed $stage_label; refusing to overwrite";
    }
    my $actual_raw = readlink($active_link);
    if (!defined($actual_raw) || $actual_raw ne $exp_link_raw || $lst[0] != $exp_link_dev || $lst[1] != $exp_link_ino) {
        return "Target CLI link changed $stage_label; refusing to overwrite";
    }
    if ($already_points eq "1") {
        my @cst = lstat($global_current);
        if (!@cst || !S_ISLNK($cst[2])) {
            return "Managed global CLI current link changed $stage_label; refusing to overwrite";
        }
        my $cur_raw = readlink($global_current);
        if (!defined($cur_raw) || $cur_raw ne $exp_cur_raw || $cst[0] != $exp_cur_dev || $cst[1] != $exp_cur_ino) {
            return "Managed global CLI current link changed $stage_label; refusing to overwrite";
        }
    }
    if ($check_receipt) {
        if ($exp_rec_mode eq "absent") {
            if (lstat($receipt_path)) {
                return "Global CLI receipt changed $stage_label; refusing to overwrite";
            }
        } else {
            my $rfh;
            if (!sysopen($rfh, $receipt_path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)) {
                return "Global CLI receipt changed $stage_label; refusing to overwrite";
            }
            my @rst = stat($rfh);
            if (!@rst || !S_ISREG($rst[2]) || $rst[0] != $exp_rec_dev || $rst[1] != $exp_rec_ino || $rst[7] > 65536) {
                close($rfh);
                return "Global CLI receipt changed $stage_label; refusing to overwrite";
            }
            binmode($rfh);
            my $rsha = Digest::SHA->new(256);
            my $rtotal = 0;
            my $rbuf = "";
            while (1) {
                my $rn = sysread($rfh, $rbuf, 8192);
                if (!defined($rn)) {
                    close($rfh);
                    return "Global CLI receipt changed $stage_label; refusing to overwrite";
                }
                last if $rn == 0;
                $rtotal += $rn;
                if ($rtotal > 65536) {
                    close($rfh);
                    return "Global CLI receipt changed $stage_label; refusing to overwrite";
                }
                $rsha->add($rbuf);
            }
            close($rfh);
            if ($rsha->hexdigest ne $exp_rec_sha) {
                return "Global CLI receipt changed $stage_label; refusing to overwrite";
            }
        }
    }
    return undef;
}

sub verify_slot_and_receipt_commitment {
    my ($stage_label, $check_receipt) = @_;
    if (my $err = check_slot_and_receipt_commitment($stage_label, $check_receipt)) {
        fail(75, $err);
    }
}

sub is_version_dir_referenced_by_link {
    my ($vdir, $link) = @_;
    my $vdir_abs = abs_path($vdir);
    my $raw = readlink($link);
    if (defined($raw)) {
        return 1 if ($raw eq $vdir || index($raw, "$vdir/") == 0);
        if (defined($vdir_abs)) {
            return 1 if ($raw eq $vdir_abs || index($raw, "$vdir_abs/") == 0);
        }
    }
    my $resolved = abs_path($link);
    if (defined($resolved)) {
        return 1 if ($resolved eq $vdir || index($resolved, "$vdir/") == 0);
        if (defined($vdir_abs)) {
            return 1 if ($resolved eq $vdir_abs || index($resolved, "$vdir_abs/") == 0);
        }
    }
    return 0;
}

sub is_version_dir_referenced {
    my ($vdir) = @_;
    return 1 if is_version_dir_referenced_by_link($vdir, $global_current);
    return 1 if is_version_dir_referenced_by_link($vdir, $active_link);
    return 0;
}

sub remove_version_dir_if_unreferenced {
    my ($vdir) = @_;
    return unless lstat($vdir);
    return if is_version_dir_referenced($vdir);
    remove_tree($vdir, { safe => 0, error => \my $err });
}

sub replace_symlink_atomic_perl {
    my ($target_val, $link_dest) = @_;
    my $tmp = dirname($link_dest) . "/.alibai-restore-" . $$ . "-" . int(rand(1000000));
    unlink($tmp);
    symlink($target_val, $tmp) or return 0;
    if ($chown_root eq "1") {
        system("/usr/sbin/chown", "-h", "0:0", $tmp) == 0 or do { unlink($tmp); return 0; };
    }
    rename($tmp, $link_dest) or do { unlink($tmp); return 0; };
    return 1;
}

sub hash_regular_file_strict {
    my ($path, $max_bytes) = @_;
    my $fh;
    sysopen($fh, $path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or return undef;
    my @st = stat($fh);
    if (!@st || !S_ISREG($st[2]) || $st[7] > $max_bytes) {
        close($fh);
        return undef;
    }
    binmode($fh);
    my $sha = Digest::SHA->new(256);
    my $total = 0;
    my $buf = "";
    while (1) {
        my $n = sysread($fh, $buf, 65536);
        if (!defined($n)) {
            close($fh);
            return undef;
        }
        last if $n == 0;
        $total += $n;
        if ($total > $max_bytes) {
            close($fh);
            return undef;
        }
        $sha->add($buf);
    }
    close($fh);
    return $sha->hexdigest;
}

# Walks the entire extracted tree without following symlinks, enforcing strict regular-file/dir
# types, no hardlinks, safe relative paths, deterministic POSIX modes, root ownership, and
# macOS ACL safety on EVERY directory and EVERY file BEFORE promotion or activation!
sub verify_and_normalize_extracted_tree {
    my ($root_dir, $cleanup_cb) = @_;
    my $total_entries = 0;
    my $total_bytes = 0;
    my @queue = ("");

    # Pass 1: traverse, validate types/paths/counts/hardlinks, and normalize mode + owner
    my @all_entries = (["", 1]); # [rel_path, is_dir]
    chmod(0755, $root_dir)
        or do { $cleanup_cb->(); fail(1, "Failed to normalize extracted root permissions"); };
    if ($chown_root eq "1") {
        system("/usr/sbin/chown", "0:0", $root_dir) == 0
            or do { $cleanup_cb->(); fail(1, "Failed to set root ownership on extracted root"); };
    }

    while (@queue) {
        my $rel_dir = shift @queue;
        my $abs_dir = $rel_dir eq "" ? $root_dir : "$root_dir/$rel_dir";
        opendir(my $dh, $abs_dir)
            or do { $cleanup_cb->(); fail(76, "Failed to read extracted directory $abs_dir: $!"); };
        my @names = sort readdir($dh);
        closedir($dh);

        for my $name (@names) {
            next if ($name eq "." || $name eq "..");
            if ($name eq "" || $name =~ /[\0\r\n\/]/ || $name eq "..") {
                $cleanup_cb->();
                fail(76, "Refusing unsafe extracted path component in CLI archive");
            }
            $total_entries++;
            if ($total_entries > $MAX_EXTRACTED_FILES) {
                $cleanup_cb->();
                fail(76, "Extracted CLI archive exceeds maximum allowed file count");
            }
            my $rel_path = $rel_dir eq "" ? $name : "$rel_dir/$name";
            my $abs_path = "$root_dir/$rel_path";
            my @st = lstat($abs_path);
            if (!@st) {
                $cleanup_cb->();
                fail(76, "Failed to lstat extracted archive entry $rel_path");
            }
            my ($mode, $nlink, $size) = ($st[2], $st[3], $st[7]);
            if (S_ISLNK($mode)) {
                $cleanup_cb->();
                fail(76, "Refusing symlink entry '$rel_path' in extracted CLI archive");
            }
            if (S_ISDIR($mode)) {
                chmod(0755, $abs_path)
                    or do { $cleanup_cb->(); fail(1, "Failed to normalize extracted directory permissions on $rel_path"); };
                if ($chown_root eq "1") {
                    system("/usr/sbin/chown", "0:0", $abs_path) == 0
                        or do { $cleanup_cb->(); fail(1, "Failed to set root ownership on extracted directory $rel_path"); };
                }
                push @all_entries, [$rel_path, 1];
                push @queue, $rel_path;
            } elsif (S_ISREG($mode)) {
                if ($nlink > 1) {
                    $cleanup_cb->();
                    fail(76, "Refusing hardlinked file '$rel_path' in extracted CLI archive");
                }
                $total_bytes += $size;
                if ($total_bytes > $MAX_EXTRACTED_BYTES) {
                    $cleanup_cb->();
                    fail(76, "Extracted CLI archive exceeds maximum allowed byte size");
                }
                my $desired_mode = ($rel_path eq "bin/alibai") ? 0755 : 0644;
                chmod($desired_mode, $abs_path)
                    or do { $cleanup_cb->(); fail(1, "Failed to normalize extracted file permissions on $rel_path"); };
                if ($chown_root eq "1") {
                    system("/usr/sbin/chown", "0:0", $abs_path) == 0
                        or do { $cleanup_cb->(); fail(1, "Failed to set root ownership on extracted file $rel_path"); };
                }
                push @all_entries, [$rel_path, 0];
            } else {
                $cleanup_cb->();
                fail(76, "Refusing non-regular entry '$rel_path' in extracted CLI archive");
            }
        }
    }

    # Pass 2: verify EVERY directory and file's type, exact POSIX mode (zero SUID/SGID/sticky/g+w/o+w),
    # ownership, and macOS ACL safety BEFORE promotion or activation!
    for my $item (@all_entries) {
        my ($rel_path, $is_dir) = @$item;
        my $abs_path = $rel_path eq "" ? $root_dir : "$root_dir/$rel_path";
        my @st = lstat($abs_path);
        if (!@st || S_ISLNK($st[2])) {
            $cleanup_cb->();
            fail(76, "Extracted CLI entry changed or became symlink: $rel_path");
        }
        my ($mode, $nlink, $uid) = ($st[2], $st[3], $st[4]);
        if ($is_dir) {
            if (!S_ISDIR($mode)) {
                $cleanup_cb->();
                fail(76, "Extracted CLI directory changed type: $rel_path");
            }
        } else {
            if (!S_ISREG($mode) || $nlink > 1) {
                $cleanup_cb->();
                fail(76, "Extracted CLI file changed type or link count: $rel_path");
            }
        }
        my $perm_bits = $mode & 07777;
        my $expected_perm = ($is_dir || $rel_path eq "bin/alibai") ? 0755 : 0644;
        if (($mode & 07000) != 0 || $perm_bits != $expected_perm) {
            $cleanup_cb->();
            fail(73, sprintf("Unsafe extracted CLI permissions on %s (mode %04o != %04o)", $abs_path, $perm_bits, $expected_perm));
        }
        if (starts_with_ancestor($abs_path, $enforce_from)) {
            if ($uid != $expected_uid) {
                $cleanup_cb->();
                fail(73, "Unsafe extracted CLI ownership on $abs_path (uid $uid != $expected_uid)");
            }
            check_macos_acl_safe($abs_path);
        }
    }

    # Verify all required files exist as regular files
    for my $req_rel (
        "bin/alibai",
        "resources/viewer/index.html",
        "resources/browser/grouped-evidence.js",
        "resources/skills/alibai/SKILL.md"
    ) {
        my $req_abs = "$root_dir/$req_rel";
        my @rst = lstat($req_abs);
        if (!@rst || S_ISLNK($rst[2]) || !S_ISREG($rst[2])) {
            $cleanup_cb->();
            fail(76, "Extracted CLI archive is missing required regular file '$req_rel'");
        }
    }

    # Verify extracted bin/alibai SHA-256 matches the exact binary verified by Rust
    my $actual_bin_sha = hash_regular_file_strict("$root_dir/bin/alibai", $MAX_EXTRACTED_BYTES);
    if (!defined($actual_bin_sha) || $actual_bin_sha ne $exp_bin_sha) {
        $cleanup_cb->();
        fail(76, "Extracted CLI binary SHA-256 mismatch inside elevated installer");
    }
}

# 1. Prove full POSIX + macOS ACL safety BEFORE any mkdir/chmod/chown/mutation!
verify_all_paths_safe();

# 2. Prove external slot + current + receipt commitment BEFORE any mutation!
verify_slot_and_receipt_commitment("before global update", 1);

# 3. Create ONLY missing directories along global_root/versions (NEVER chmod/chown pre-existing dirs!)
for my $prefix (collect_prefixes($versions_dir)) {
    if (!lstat($prefix)) {
        mkdir($prefix, 0755)
            or fail(1, "Failed to create global managed directory $prefix: $!");
        chmod(0755, $prefix)
            or fail(1, "Failed to set permissions on $prefix: $!");
        if ($chown_root eq "1") {
            system("/usr/sbin/chown", "0:0", $prefix) == 0
                or fail(1, "Failed to set root ownership on $prefix");
        }
    }
}
verify_all_paths_safe();

# 4. Acquire cross-process exclusive scope flock on <global_root>/.lock with strict
#    POSIX + macOS ACL + post-flock (dev, ino) lock-file identity verification!
my $lock_existed = lstat($lock_path) ? 1 : 0;
sysopen(my $lock_fh, $lock_path, O_RDWR | O_CREAT | O_NOFOLLOW, 0600)
    or fail(73, "Unsafe global managed CLI directory: failed to open scope lock $lock_path: $!");
my @lst_lock = stat($lock_fh);
if (!@lst_lock || !S_ISREG($lst_lock[2])) {
    close($lock_fh);
    fail(73, "Unsafe global managed CLI directory: scope lock is not a regular file");
}
if (!$lock_existed) {
    chmod(0600, $lock_fh) or fail(1, "Failed to chmod scope lock");
    if ($chown_root eq "1") {
        system("/usr/sbin/chown", "0:0", $lock_path) == 0
            or fail(1, "Failed to chown scope lock");
    }
    @lst_lock = stat($lock_fh);
}
check_posix_and_acl($lock_path, 0);
flock($lock_fh, LOCK_EX)
    or fail(1, "Failed to acquire exclusive global CLI scope lock: $!");
{
    my @dst_lock = lstat($lock_path);
    if (!@dst_lock || S_ISLNK($dst_lock[2]) || !S_ISREG($dst_lock[2])
        || $dst_lock[0] != $lst_lock[0] || $dst_lock[1] != $lst_lock[1]) {
        close($lock_fh);
        fail(73, "Unsafe global managed CLI directory: scope lock identity changed while acquiring lock");
    }
    check_posix_and_acl($lock_path, 0);
}

# 5. Re-verify safety, reconcile any prior crash drift, check commitment & monotonic version INSIDE lock!
verify_all_paths_safe();
reconcile_global_managed_scope_locked();
verify_slot_and_receipt_commitment("before global update", 1);
if (my $mono_err = check_monotonic_upgrade()) {
    fail(78, $mono_err);
}

# 6. Create root-owned private 0700 staging dir and ingest staged archive via single verified fd stream
mkdir($root_stage, 0700)
    or fail(1, "Failed to create private root staging directory $root_stage: $!");
chmod(0700, $root_stage)
    or do { remove_tree($root_stage); fail(1, "Failed to set permissions on root staging directory"); };
if ($chown_root eq "1") {
    system("/usr/sbin/chown", "0:0", $root_stage) == 0
        or do { remove_tree($root_stage); fail(1, "Failed to set ownership on root staging directory"); };
}

my $cleanup_stage = sub {
    unlink($tmp_current) if lstat($tmp_current);
    unlink($tmp_link) if lstat($tmp_link);
    remove_tree($root_stage, { safe => 0, error => \my $e }) if lstat($root_stage);
};

{
    my $in;
    if (!sysopen($in, $staged_archive, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)) {
        $cleanup_stage->();
        fail(76, "Refusing unsafe or unreadable staged archive: $!");
    }
    my @ast = stat($in);
    if (!@ast) {
        close($in);
        $cleanup_stage->();
        fail(76, "Failed to inspect opened staged archive");
    }
    my ($adev, $aino, $amode, $asize) = ($ast[0], $ast[1], $ast[2], $ast[7]);
    if (!S_ISREG($amode)) {
        close($in);
        $cleanup_stage->();
        fail(76, "Staged archive is not a regular file");
    }
    if ($adev != $exp_arch_dev || $aino != $exp_arch_ino) {
        close($in);
        $cleanup_stage->();
        fail(76, "Staged archive file identity mismatch");
    }
    if ($asize > $max_arch_bytes || $exp_arch_size > $max_arch_bytes) {
        close($in);
        $cleanup_stage->();
        fail(76, "Staged archive exceeds maximum allowed byte limit");
    }
    if ($asize != $exp_arch_size) {
        close($in);
        $cleanup_stage->();
        fail(76, "Staged archive size mismatch");
    }

    my $out;
    if (!sysopen($out, $root_archive, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600)) {
        close($in);
        $cleanup_stage->();
        fail(1, "Failed to create private root archive copy: $!");
    }
    binmode($in);
    binmode($out);

    my $sha = Digest::SHA->new(256);
    my $total = 0;
    my $buf = "";
    while (1) {
        my $n = sysread($in, $buf, 65536);
        if (!defined($n)) {
            close($in);
            close($out);
            $cleanup_stage->();
            fail(76, "Error reading staged archive: $!");
        }
        last if $n == 0;
        $total += $n;
        if ($total > $max_arch_bytes || $total > $exp_arch_size) {
            close($in);
            close($out);
            $cleanup_stage->();
            fail(76, "Staged archive exceeded maximum allowed byte limit during read");
        }
        $sha->add($buf);
        my $off = 0;
        while ($off < $n) {
            my $w = syswrite($out, $buf, $n - $off, $off);
            if (!defined($w) || $w <= 0) {
                close($in);
                close($out);
                $cleanup_stage->();
                fail(1, "Error writing private root archive copy: $!");
            }
            $off += $w;
        }
    }
    close($in);
    if (!close($out)) {
        $cleanup_stage->();
        fail(1, "Failed closing private root archive copy: $!");
    }
    if ($total != $exp_arch_size) {
        $cleanup_stage->();
        fail(76, "Staged archive byte count changed during read");
    }
    my $actual_sha = $sha->hexdigest;
    if ($actual_sha ne $exp_arch_sha) {
        $cleanup_stage->();
        fail(76, "Archive SHA-256 mismatch inside elevated installer");
    }
}

# 7. Extract strictly from the verified root-owned archive copy with metadata restoration disabled,
#    then verify the ENTIRE extracted tree (types, paths, POSIX modes, owner, macOS ACLs, bin SHA-256)
#    and write immutable per-version metadata BEFORE promoting or activating!
mkdir($root_extracted, 0700)
    or do { $cleanup_stage->(); fail(1, "Failed to create extraction directory"); };
my @tar_cmd = ("/usr/bin/tar", "-xzf", $root_archive, "-C", $root_extracted,
    "--no-same-owner", "--no-same-permissions");
if ($is_macos eq "1") {
    push @tar_cmd, "--no-acls", "--no-xattrs", "--no-fflags", "--no-mac-metadata";
}
system(@tar_cmd) == 0
    or do { $cleanup_stage->(); fail(1, "Failed to extract verified CLI archive"); };

verify_and_normalize_extracted_tree($root_extracted, $cleanup_stage);

# Write immutable per-version metadata.json INSIDE $root_extracted BEFORE moving to versions/<version>
{
    my $mfh;
    if (!sysopen($mfh, $extracted_meta, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0644)) {
        $cleanup_stage->();
        fail(77, "Failed to write immutable version metadata: $!");
    }
    binmode($mfh);
    my $mcontent = "$version_meta_json\n";
    my $mlen = length($mcontent);
    my $moff = 0;
    while ($moff < $mlen) {
        my $mw = syswrite($mfh, $mcontent, $mlen - $moff, $moff);
        if (!defined($mw) || $mw <= 0) {
            close($mfh);
            $cleanup_stage->();
            fail(77, "Failed writing immutable version metadata: $!");
        }
        $moff += $mw;
    }
    close($mfh) or do { $cleanup_stage->(); fail(77, "Failed closing immutable version metadata"); };
    chmod(0644, $extracted_meta)
        or do { $cleanup_stage->(); fail(77, "Failed to chmod immutable version metadata"); };
    if ($chown_root eq "1") {
        system("/usr/sbin/chown", "0:0", $extracted_meta) == 0
            or do { $cleanup_stage->(); fail(77, "Failed to chown immutable version metadata"); };
    }
    check_posix_and_acl($extracted_meta, 0);
}

# 8. Promote verified extraction to versions/<version> without EVER touching a live referenced version!
#    During an interrupted first transition retry (`$already_points ne "1"`), `$active_link` still
#    points to the bundled CLI while `$global_current` may point to an unpublished `$final_ver_dir`.
#    Verify `$active_link` does NOT reference `$final_ver_dir` (or `$global_current`), detach the
#    unpublished `$global_current` if needed, and cleanly install the verified extraction!
if (lstat($final_ver_dir)) {
    if ($already_points eq "1") {
        if (is_version_dir_referenced($final_ver_dir)) {
            $cleanup_stage->();
            fail(75, "Target CLI version directory changed before global update; refusing to overwrite");
        }
    } else {
        if (is_version_dir_referenced_by_link($final_ver_dir, $active_link)
            || active_link_is_published_to_current()) {
            $cleanup_stage->();
            fail(75, "Target CLI version directory is referenced by active link; refusing to overwrite");
        }
        if (is_version_dir_referenced_by_link($final_ver_dir, $global_current)) {
            unlink($global_current)
                or do { $cleanup_stage->(); fail(1, "Failed to detach unpublished global current pointer"); };
        }
    }
    remove_version_dir_if_unreferenced($final_ver_dir);
    if (lstat($final_ver_dir)) {
        $cleanup_stage->();
        fail(75, "Refusing to overwrite referenced version directory");
    }
}
rename($root_extracted, $final_ver_dir)
    or do { $cleanup_stage->(); fail(1, "Failed to move extracted CLI into $final_ver_dir: $!"); };

# 9. Stage derived metadata mirrors & temp symlinks (WITHOUT mutating live state.json / receipt.json yet!)
verify_all_paths_safe();
my $stage_write_ok = 1;
{
    for my $pair ([$stage_state, "$state_json\n"], [$stage_receipt, "$receipt_json\n"]) {
        my ($sp, $content) = @$pair;
        my $fh;
        if (!sysopen($fh, $sp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0644)) {
            $stage_write_ok = 0;
            last;
        }
        binmode($fh);
        my $len = length($content);
        my $off = 0;
        while ($off < $len) {
            my $w = syswrite($fh, $content, $len - $off, $off);
            if (!defined($w) || $w <= 0) {
                $stage_write_ok = 0;
                last;
            }
            $off += $w;
        }
        close($fh) or $stage_write_ok = 0;
        last unless $stage_write_ok;
        chmod(0644, $sp) or $stage_write_ok = 0;
        if ($chown_root eq "1") {
            system("/usr/sbin/chown", "0:0", $sp) == 0 or $stage_write_ok = 0;
        }
        last unless $stage_write_ok;
    }
}
if (!$stage_write_ok) {
    remove_version_dir_if_unreferenced($final_ver_dir);
    $cleanup_stage->();
    fail(77, "Failed to stage global CLI metadata");
}

symlink($final_bin, $tmp_current)
    or do { remove_version_dir_if_unreferenced($final_ver_dir); $cleanup_stage->(); fail(1, "Failed to stage current symlink"); };
if ($chown_root eq "1") {
    system("/usr/sbin/chown", "-h", "0:0", $tmp_current) == 0
        or do { remove_version_dir_if_unreferenced($final_ver_dir); $cleanup_stage->(); fail(1, "Failed to chown staged current symlink"); };
}

# 10. Final pre-publish verification (slot + current + receipt WITH check_receipt=1 + monotonic version)
#     IMMEDIATELY BEFORE the single atomic publish point!
if (my $commit_err = check_slot_and_receipt_commitment("during update", 1)) {
    remove_version_dir_if_unreferenced($final_ver_dir);
    $cleanup_stage->();
    fail(75, $commit_err);
}
if (my $mono_err = check_monotonic_upgrade()) {
    remove_version_dir_if_unreferenced($final_ver_dir);
    $cleanup_stage->();
    fail(78, $mono_err);
}

if ($already_points ne "1") {
    symlink($global_current, $tmp_link)
        or do { remove_version_dir_if_unreferenced($final_ver_dir); $cleanup_stage->(); fail(1, "Failed to stage external CLI symlink"); };
    if ($chown_root eq "1") {
        system("/usr/sbin/chown", "-h", "0:0", $tmp_link) == 0
            or do { remove_version_dir_if_unreferenced($final_ver_dir); $cleanup_stage->(); fail(1, "Failed to chown staged external CLI symlink"); };
    }
    my $prev_cur = readlink($global_current);

    if (!rename($tmp_current, $global_current)) {
        remove_version_dir_if_unreferenced($final_ver_dir);
        $cleanup_stage->();
        fail(1, "Failed to update global CLI current pointer");
    }

    # Re-verify external slot + receipt commitment RIGHT BEFORE atomic flip of active_link!
    if (my $commit_err = check_slot_and_receipt_commitment("during update", 1)) {
        if (defined($prev_cur)) {
            replace_symlink_atomic_perl($prev_cur, $global_current);
        } else {
            unlink($global_current);
        }
        remove_version_dir_if_unreferenced($final_ver_dir);
        $cleanup_stage->();
        fail(75, $commit_err);
    }

    if (!rename($tmp_link, $active_link)) {
        if (defined($prev_cur)) {
            replace_symlink_atomic_perl($prev_cur, $global_current);
        } else {
            unlink($global_current);
        }
        remove_version_dir_if_unreferenced($final_ver_dir);
        $cleanup_stage->();
        fail(1, "Failed to update global CLI link");
    }
} else {
    # Single atomic publish point for standalone upgrades: `current` symlink atomically publishes
    # both the verified binary AND its immutable versions/<version>/metadata.json!
    if (!rename($tmp_current, $global_current)) {
        remove_version_dir_if_unreferenced($final_ver_dir);
        $cleanup_stage->();
        fail(1, "Failed to activate global CLI version");
    }
}

# 11. Post-publish derived mirror updates (state.json & receipt.json).
#     If interrupted before this step, `current` + immutable `versions/<version>/metadata.json`
#     are ALREADY live and consistent, and the next entry reconciles cleanly!
rename($stage_state, $state_path)
    or do { $cleanup_stage->(); fail(77, "Failed to finalize global CLI state metadata"); };
rename($stage_receipt, $receipt_path)
    or do { $cleanup_stage->(); fail(77, "Failed to finalize global CLI receipt metadata"); };

# 12. Clean up temporary staging/mirror files only; NEVER bulk-prune older version directories
#     (so any remaining external references or recovery paths stay intact) and NEVER unlink `.lock`!
if (opendir(my $gdh, $global_root)) {
    while (my $entry = readdir($gdh)) {
        next unless ($entry =~ /^\.(staging|current-tmp|state\.json\.tmp|receipt\.json\.tmp|atomic-tmp)-/);
        my $p = "$global_root/$entry";
        if (-d $p && !-l $p) {
            remove_tree($p, { safe => 0, error => \my $e });
        } else {
            unlink($p);
        }
    }
    closedir($gdh);
}

$cleanup_stage->();
exit(0);
"#;

const ELEVATED_GLOBAL_CLI_RECONCILE_PERL: &str = r#"
use strict;
use warnings;
use Errno qw(ENOENT);
use Fcntl qw(:DEFAULT :flock :mode);
use File::Basename qw(dirname);
use File::Path qw(remove_tree);
use Cwd qw(abs_path);

umask 022;

my (
    $active_link,
    $exp_link_raw,
    $exp_link_dev,
    $exp_link_ino,
    $exp_cur_raw,
    $exp_cur_dev,
    $exp_cur_ino,
    $expected_live_ver,
    $global_root,
    $enforce_from,
    $expected_uid,
    $chown_root,
    $receipt_json,
    $is_macos
) = @ARGV;

sub fail {
    my ($code, $msg) = @_;
    print STDERR "$msg\n";
    exit($code);
}

my $link_parent    = dirname($active_link);
my $versions_dir   = "$global_root/versions";
my $global_current = "$global_root/current";
my $state_path     = "$global_root/state.json";
my $receipt_path   = "$global_root/receipt.json";
my $lock_path      = "$global_root/.lock";

my %SAFE_RO_ACL_PERMS = map { $_ => 1 } qw(
    read list search execute readattr readextattr readsecurity
    file_inherit directory_inherit limit_inherit only_inherit
);

sub starts_with_ancestor {
    my ($path, $ancestor) = @_;
    return 1 if $ancestor eq "/";
    return 1 if $path eq $ancestor;
    return ($path =~ /^\Q$ancestor\E\//) ? 1 : 0;
}

sub collect_prefixes {
    my ($path) = @_;
    my @out = ("/");
    my @parts = grep { length($_) > 0 } split(/\//, $path);
    my $acc = "";
    for my $part (@parts) {
        $acc .= "/$part";
        push @out, $acc;
    }
    return @out;
}

sub check_macos_acl_safe {
    my ($path) = @_;
    return unless $is_macos eq "1";
    open(my $fh, "-|", "/bin/ls", "-ld", "-e", "--", $path)
        or fail(73, "Unsafe global managed CLI directory: failed to inspect macOS ACLs for $path");
    my @raw_lines = <$fh>;
    close($fh)
        or fail(73, "Unsafe global managed CLI directory: macOS ACL inspection failed for $path");
    my @lines = grep { length($_) > 0 } map { s/^\s+|\s+$//gr } @raw_lines;
    fail(73, "Unsafe global managed CLI directory: empty macOS ACL output for $path")
        unless @lines > 0;
    for my $i (1 .. $#lines) {
        my $line = $lines[$i];
        $line =~ /^(\d+):\s+(.+)$/
            or fail(73, "Unsafe global managed CLI directory: unrecognized macOS ACL format on $path");
        my @toks = split(/\s+/, $2);
        fail(73, "Unsafe global managed CLI directory: malformed macOS ACL entry on $path")
            if @toks < 3;
        my $perms_str = pop @toks;
        my $action = pop @toks;
        fail(73, "Unsafe global managed CLI directory: unrecognized macOS ACL action on $path")
            unless ($action eq "allow" || $action eq "deny");
        next if $action eq "deny";
        pop @toks if (@toks > 0 && $toks[-1] eq "inherited");
        my $principal = join(" ", @toks);
        fail(73, "Unsafe global managed CLI directory: missing macOS ACL principal on $path")
            if $principal eq "";
        next if ($expected_uid == 0 && $principal eq "user:root");
        my @perms = split(/,/, $perms_str);
        fail(73, "Unsafe global managed CLI directory: empty macOS ACL permissions on $path")
            unless @perms > 0;
        for my $p (@perms) {
            if (!$SAFE_RO_ACL_PERMS{$p}) {
                fail(73, "Unsafe global managed CLI directory macOS ACL on $path ($principal allow $perms_str)");
            }
        }
    }
}

sub check_posix_and_acl {
    my ($path, $symlink_ok) = @_;
    my @st = lstat($path)
        or fail(73, "Unsafe global managed CLI directory: failed to lstat $path");
    my ($mode, $uid) = ($st[2], $st[4]);
    my $is_link = S_ISLNK($mode);
    fail(73, "Unsafe global managed CLI directory: symlink component at $path")
        if (!$symlink_ok && $is_link);
    if (starts_with_ancestor($path, $enforce_from)) {
        if ($uid != $expected_uid) {
            fail(73, "Unsafe global managed CLI directory ownership on $path (uid $uid != $expected_uid)");
        }
        if (!$is_link && (($mode & 022) != 0)) {
            fail(73, "Unsafe global managed CLI directory permissions on $path");
        }
        check_macos_acl_safe($path);
    }
}

sub verify_dir_chain_safe {
    my ($dir) = @_;
    for my $prefix (collect_prefixes($dir)) {
        my @st = lstat($prefix);
        if (@st) {
            if (S_ISLNK($st[2]) || !S_ISDIR($st[2])) {
                fail(73, "Path component is not a real directory: $prefix");
            }
            check_posix_and_acl($prefix, 0);
        } elsif ($!{ENOENT}) {
            last;
        } else {
            fail(73, "Failed to inspect ancestor directory $prefix: $!");
        }
    }
}

sub read_optional_regular_file {
    my ($path) = @_;
    my $fh;
    return undef unless sysopen($fh, $path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    my @st = stat($fh);
    if (!@st || !S_ISREG($st[2]) || $st[7] > 1048576) {
        close($fh);
        return undef;
    }
    binmode($fh);
    local $/;
    my $data = <$fh>;
    close($fh);
    return $data;
}

sub write_file_atomic_in_dir {
    my ($target, $bytes, $mode, $tmp_dir) = @_;
    my $tmp = "$tmp_dir/.atomic-tmp-" . $$ . "-" . int(rand(1000000));
    unlink($tmp);
    sysopen(my $fh, $tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, $mode)
        or return 0;
    binmode($fh);
    my $len = length($bytes);
    my $off = 0;
    while ($off < $len) {
        my $w = syswrite($fh, $bytes, $len - $off, $off);
        if (!defined($w) || $w <= 0) {
            close($fh);
            unlink($tmp);
            return 0;
        }
        $off += $w;
    }
    close($fh) or do { unlink($tmp); return 0; };
    chmod($mode, $tmp) or do { unlink($tmp); return 0; };
    if ($chown_root eq "1") {
        system("/usr/sbin/chown", "0:0", $tmp) == 0 or do { unlink($tmp); return 0; };
    }
    rename($tmp, $target) or do { unlink($tmp); return 0; };
    return 1;
}

verify_dir_chain_safe($link_parent);
verify_dir_chain_safe($global_root);
if (!lstat($global_root)) {
    fail(73, "Global managed CLI directory does not exist: $global_root");
}
if (my @kst = lstat($lock_path)) {
    if (S_ISLNK($kst[2]) || !S_ISREG($kst[2])) {
        fail(73, "Unsafe global managed CLI directory: scope lock is not a regular file");
    }
    check_posix_and_acl($lock_path, 0);
}

my $lock_existed = lstat($lock_path) ? 1 : 0;
sysopen(my $lock_fh, $lock_path, O_RDWR | O_CREAT | O_NOFOLLOW, 0600)
    or fail(73, "Unsafe global managed CLI directory: failed to open scope lock $lock_path: $!");
my @lst_lock = stat($lock_fh);
if (!@lst_lock || !S_ISREG($lst_lock[2])) {
    close($lock_fh);
    fail(73, "Unsafe global managed CLI directory: scope lock is not a regular file");
}
if (!$lock_existed) {
    chmod(0600, $lock_fh) or fail(1, "Failed to chmod scope lock");
    if ($chown_root eq "1") {
        system("/usr/sbin/chown", "0:0", $lock_path) == 0
            or fail(1, "Failed to chown scope lock");
    }
    @lst_lock = stat($lock_fh);
}
check_posix_and_acl($lock_path, 0);
flock($lock_fh, LOCK_EX)
    or fail(1, "Failed to acquire exclusive global CLI scope lock: $!");
{
    my @dst_lock = lstat($lock_path);
    if (!@dst_lock || S_ISLNK($dst_lock[2]) || !S_ISREG($dst_lock[2])
        || $dst_lock[0] != $lst_lock[0] || $dst_lock[1] != $lst_lock[1]) {
        close($lock_fh);
        fail(73, "Unsafe global managed CLI directory: scope lock identity changed while acquiring lock");
    }
    check_posix_and_acl($lock_path, 0);
}

# Re-verify directory chains, active_link commitment, global_current commitment, and immutable metadata!
verify_dir_chain_safe($link_parent);
verify_dir_chain_safe($global_root);
for my $meta_p ($state_path, $receipt_path) {
    if (my @mst = lstat($meta_p)) {
        if (S_ISLNK($mst[2]) || !S_ISREG($mst[2])) {
            fail(77, "Refusing unsafe metadata file path: $meta_p");
        }
        check_posix_and_acl($meta_p, 0);
    }
}

my @alst = lstat($active_link);
my $al_raw = (@alst && S_ISLNK($alst[2])) ? readlink($active_link) : undef;
if (!@alst || !S_ISLNK($alst[2]) || !defined($al_raw)
    || $al_raw ne $exp_link_raw || $al_raw ne $global_current
    || $alst[0] != $exp_link_dev || $alst[1] != $exp_link_ino) {
    fail(75, "Target CLI link changed before global metadata recovery; refusing to overwrite");
}
check_posix_and_acl($active_link, 1);

my @clst = lstat($global_current);
my $cur_raw = (@clst && S_ISLNK($clst[2])) ? readlink($global_current) : undef;
if (!@clst || !S_ISLNK($clst[2]) || !defined($cur_raw)
    || $cur_raw ne $exp_cur_raw
    || $clst[0] != $exp_cur_dev || $clst[1] != $exp_cur_ino) {
    fail(75, "Managed global CLI current link changed before global metadata recovery; refusing to overwrite");
}
check_posix_and_acl($global_current, 1);

my $vc = abs_path($versions_dir);
my $bin = abs_path($global_current);
my $abin = abs_path($active_link);
if (!defined($vc) || !defined($bin) || !defined($abin) || $abin ne $bin) {
    fail(75, "Global CLI link no longer resolves to managed binary");
}
my $prefix = "$vc/";
if (index($bin, $prefix) != 0) {
    fail(75, "Global CLI binary is outside managed versions directory");
}
my $rel = substr($bin, length($prefix));
if ($rel !~ /^(\d+\.\d+\.\d+)\/bin\/alibai$/ || $1 ne $expected_live_ver) {
    fail(75, "Global CLI version changed before metadata recovery");
}

my $live_meta_path = "$versions_dir/$expected_live_ver/metadata.json";
my @lmst = lstat($live_meta_path);
if (!@lmst || S_ISLNK($lmst[2]) || !S_ISREG($lmst[2])) {
    fail(77, "Immutable version metadata is missing or unsafe: $live_meta_path");
}
check_posix_and_acl($live_meta_path, 0);
my $meta_raw = read_optional_regular_file($live_meta_path);
if (!defined($meta_raw)) {
    fail(77, "Failed to read immutable version metadata");
}
my ($m_ver)  = ($meta_raw =~ /"version"\s*:\s*"(\d+\.\d+\.\d+)"/);
my ($m_asha) = ($meta_raw =~ /"archiveSha256"\s*:\s*"([0-9a-f]{64})"/);
my ($m_bsha) = ($meta_raw =~ /"binarySha256"\s*:\s*"([0-9a-f]{64})"/);
my ($m_ts)   = ($meta_raw =~ /"installedAt"\s*:\s*"([^"\\]+)"/);
if (!defined($m_ver) || $m_ver ne $expected_live_ver || !defined($m_asha) || !defined($m_bsha)
    || $m_asha =~ /^0{64}$/ || $m_bsha =~ /^0{64}$/) {
    fail(77, "Immutable version metadata failed validation");
}
$m_ts = "1970-01-01T00:00:00Z" unless defined($m_ts);

# Clean up any stale temp files left by the interrupted publish (preserving `.lock` and all versions!)
if (opendir(my $gdh, $global_root)) {
    while (my $entry = readdir($gdh)) {
        next unless ($entry =~ /^\.(staging|current-tmp|state\.json\.tmp|receipt\.json\.tmp|atomic-tmp)-/);
        my $p = "$global_root/$entry";
        my @pst = lstat($p);
        next unless @pst;
        if (!S_ISLNK($pst[2]) && S_ISDIR($pst[2])) {
            remove_tree($p, { safe => 0, error => \my $e });
        } else {
            unlink($p);
        }
    }
    closedir($gdh);
}

my $reconciled_state = "{\n  \"version\": \"$m_ver\",\n  \"sha256\": \"$m_asha\",\n  \"binarySha256\": \"$m_bsha\",\n  \"updatedAt\": \"$m_ts\"\n}\n";
write_file_atomic_in_dir($state_path, $reconciled_state, 0644, $global_root)
    or fail(77, "Failed to write reconciled global CLI state metadata");
write_file_atomic_in_dir($receipt_path, "$receipt_json\n", 0644, $global_root)
    or fail(77, "Failed to write reconciled global CLI receipt metadata");

exit(0);
"#;

const ELEVATED_GLOBAL_CLI_INSTALL_PERL: &str = r#"
use strict;
use warnings;
use Errno qw(ENOENT);
use Fcntl qw(:DEFAULT :flock :mode);
use File::Basename qw(dirname);
use File::Path qw(remove_tree);

umask 022;

my (
    $link_path,
    $sidecar_path,
    $exp_kind,
    $exp_raw_target,
    $exp_dev,
    $exp_ino,
    $unique_suffix,
    $global_root,
    $enforce_from,
    $expected_uid,
    $chown_root,
    $receipt_json,
    $is_macos
) = @ARGV;

sub fail {
    my ($code, $msg) = @_;
    print STDERR "$msg\n";
    exit($code);
}

my %SAFE_RO_ACL_PERMS = map { $_ => 1 } qw(
    read list search execute readattr readextattr readsecurity
    file_inherit directory_inherit limit_inherit only_inherit
);

sub starts_with_ancestor {
    my ($path, $ancestor) = @_;
    return 1 if $ancestor eq "/";
    return 1 if $path eq $ancestor;
    return ($path =~ /^\Q$ancestor\E\//) ? 1 : 0;
}

sub collect_prefixes {
    my ($path) = @_;
    my @out = ("/");
    my @parts = grep { length($_) > 0 } split(/\//, $path);
    my $acc = "";
    for my $part (@parts) {
        $acc .= "/$part";
        push @out, $acc;
    }
    return @out;
}

sub check_macos_acl_safe {
    my ($path) = @_;
    return unless $is_macos eq "1";
    open(my $fh, "-|", "/bin/ls", "-ld", "-e", "--", $path)
        or fail(73, "Unsafe global managed CLI directory: failed to inspect macOS ACLs for $path");
    my @raw_lines = <$fh>;
    close($fh)
        or fail(73, "Unsafe global managed CLI directory: macOS ACL inspection failed for $path");
    my @lines = grep { length($_) > 0 } map { s/^\s+|\s+$//gr } @raw_lines;
    fail(73, "Unsafe global managed CLI directory: empty macOS ACL output for $path")
        unless @lines > 0;
    for my $i (1 .. $#lines) {
        my $line = $lines[$i];
        $line =~ /^(\d+):\s+(.+)$/
            or fail(73, "Unsafe global managed CLI directory: unrecognized macOS ACL format on $path");
        my @toks = split(/\s+/, $2);
        fail(73, "Unsafe global managed CLI directory: malformed macOS ACL entry on $path")
            if @toks < 3;
        my $perms_str = pop @toks;
        my $action = pop @toks;
        fail(73, "Unsafe global managed CLI directory: unrecognized macOS ACL action on $path")
            unless ($action eq "allow" || $action eq "deny");
        next if $action eq "deny";
        pop @toks if (@toks > 0 && $toks[-1] eq "inherited");
        my $principal = join(" ", @toks);
        fail(73, "Unsafe global managed CLI directory: missing macOS ACL principal on $path")
            if $principal eq "";
        next if ($expected_uid == 0 && $principal eq "user:root");
        my @perms = split(/,/, $perms_str);
        fail(73, "Unsafe global managed CLI directory: empty macOS ACL permissions on $path")
            unless @perms > 0;
        for my $p (@perms) {
            if (!$SAFE_RO_ACL_PERMS{$p}) {
                fail(73, "Unsafe global managed CLI directory macOS ACL on $path ($principal allow $perms_str)");
            }
        }
    }
}

sub check_posix_and_acl {
    my ($path, $symlink_ok) = @_;
    my @st = lstat($path)
        or fail(73, "Unsafe global managed CLI directory: failed to lstat $path");
    my ($mode, $uid) = ($st[2], $st[4]);
    my $is_link = S_ISLNK($mode);
    fail(73, "Unsafe global managed CLI directory: symlink component at $path")
        if (!$symlink_ok && $is_link);
    if (starts_with_ancestor($path, $enforce_from)) {
        if ($uid != $expected_uid) {
            fail(73, "Unsafe global managed CLI directory ownership on $path (uid $uid != $expected_uid)");
        }
        if (!$is_link && (($mode & 022) != 0)) {
            fail(73, "Unsafe global managed CLI directory permissions on $path");
        }
        check_macos_acl_safe($path);
    }
}

sub verify_dir_chain_safe {
    my ($dir, $check_security) = @_;
    for my $prefix (collect_prefixes($dir)) {
        my @st = lstat($prefix);
        if (@st) {
            if (S_ISLNK($st[2]) || !S_ISDIR($st[2])) {
                fail(73, "Parent path is not a real directory: $prefix");
            }
            if ($check_security) {
                check_posix_and_acl($prefix, 0);
            }
        } elsif ($!{ENOENT}) {
            last;
        } else {
            fail(73, "Failed to inspect parent directory $prefix: $!");
        }
    }
}

my $enforce_global_security = (defined($global_root) && $global_root ne "") ? 1 : 0;
my $link_parent = dirname($link_path);
verify_dir_chain_safe($link_parent, $enforce_global_security);

my $lock_fh;
if ($enforce_global_security) {
    verify_dir_chain_safe($global_root, 1);
    for my $prefix (collect_prefixes($global_root)) {
        if (!lstat($prefix)) {
            mkdir($prefix, 0755)
                or fail(1, "Failed to create global managed directory $prefix: $!");
            chmod(0755, $prefix)
                or fail(1, "Failed to set permissions on $prefix: $!");
            if ($chown_root eq "1") {
                system("/usr/sbin/chown", "0:0", $prefix) == 0
                    or fail(1, "Failed to set root ownership on $prefix");
            }
        }
    }
    verify_dir_chain_safe($global_root, 1);
    my $lock_path = "$global_root/.lock";
    if (my @kst = lstat($lock_path)) {
        if (S_ISLNK($kst[2]) || !S_ISREG($kst[2])) {
            fail(73, "Unsafe global managed CLI directory: scope lock is not a regular file");
        }
        check_posix_and_acl($lock_path, 0);
    }
    my $lock_existed = lstat($lock_path) ? 1 : 0;
    sysopen($lock_fh, $lock_path, O_RDWR | O_CREAT | O_NOFOLLOW, 0600)
        or fail(73, "Failed to open global CLI scope lock $lock_path: $!");
    my @lst = stat($lock_fh);
    if (!@lst || !S_ISREG($lst[2])) {
        close($lock_fh);
        fail(73, "Global CLI scope lock is not a regular file");
    }
    if (!$lock_existed) {
        chmod(0600, $lock_fh) or fail(1, "Failed to chmod global CLI scope lock");
        if ($chown_root eq "1") {
            system("/usr/sbin/chown", "0:0", $lock_path) == 0
                or fail(1, "Failed to chown global CLI scope lock");
        }
        @lst = stat($lock_fh);
    }
    check_posix_and_acl($lock_path, 0);
    flock($lock_fh, LOCK_EX)
        or fail(1, "Failed to acquire exclusive global CLI scope lock: $!");
    my @dst = lstat($lock_path);
    if (!@dst || S_ISLNK($dst[2]) || !S_ISREG($dst[2])
        || $dst[0] != $lst[0] || $dst[1] != $lst[1]) {
        close($lock_fh);
        fail(73, "Unsafe global managed CLI directory: scope lock identity changed while acquiring lock");
    }
    check_posix_and_acl($lock_path, 0);
    verify_dir_chain_safe($global_root, 1);
}

# Re-verify parent chain inside lock and create missing parent directories for active link.
verify_dir_chain_safe($link_parent, $enforce_global_security);
for my $prefix (collect_prefixes($link_parent)) {
    if (!lstat($prefix)) {
        mkdir($prefix, 0755)
            or fail(1, "Failed to create CLI link parent directory $prefix: $!");
    }
}
{
    my @pst = lstat($link_parent);
    if (!@pst || S_ISLNK($pst[2]) || !S_ISDIR($pst[2])) {
        fail(73, "Parent directory changed during authorization");
    }
    if ($enforce_global_security) {
        check_posix_and_acl($link_parent, 0);
    }
}

if ($exp_kind eq "absent") {
    if (lstat($link_path)) {
        fail(75, "Target appeared during authorization; refusing to overwrite");
    }
    symlink($sidecar_path, $link_path)
        or fail(1, "Failed to create CLI symlink at $link_path: $!");
    if ($chown_root eq "1") {
        system("/usr/sbin/chown", "-h", "0:0", $link_path);
    }
} else {
    my $tmp_link = "$link_parent/.alibai-link-tmp-$unique_suffix";
    unlink($tmp_link);
    symlink($sidecar_path, $tmp_link)
        or fail(1, "Failed to create temporary CLI symlink: $!");
    if ($chown_root eq "1") {
        system("/usr/sbin/chown", "-h", "0:0", $tmp_link);
    }

    my @tst = lstat($link_path);
    if ($exp_kind eq "symlink") {
        my $cur_raw = (@tst && S_ISLNK($tst[2])) ? readlink($link_path) : undef;
        if (!@tst || !S_ISLNK($tst[2]) || !defined($cur_raw) || $cur_raw ne $exp_raw_target) {
            unlink($tmp_link);
            fail(75, "Target changed during authorization; refusing to overwrite");
        }
    } elsif ($exp_kind eq "regular") {
        if (!@tst || S_ISLNK($tst[2]) || !S_ISREG($tst[2]) || $tst[0] != $exp_dev || $tst[1] != $exp_ino) {
            unlink($tmp_link);
            fail(75, "Target changed during authorization; refusing to overwrite");
        }
    } else {
        unlink($tmp_link);
        fail(1, "Unsupported target expectation kind");
    }

    rename($tmp_link, $link_path)
        or do { unlink($tmp_link); fail(1, "Failed to atomically replace CLI link $link_path: $!"); };
}

# Update global receipt inside the exact same lock when global_root is configured.
if ($enforce_global_security && defined($receipt_json) && $receipt_json ne "") {
    my $receipt_path = "$global_root/receipt.json";
    my @rst = lstat($receipt_path);
    if (!@rst || (!S_ISLNK($rst[2]) && S_ISREG($rst[2]))) {
        check_posix_and_acl($receipt_path, 0) if @rst;
        my $tmp_rec = "$global_root/.receipt.json.tmp-$unique_suffix";
        unlink($tmp_rec);
        if (sysopen(my $rfh, $tmp_rec, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0644)) {
            binmode($rfh);
            print $rfh "$receipt_json\n";
            if (close($rfh)) {
                chmod(0644, $tmp_rec);
                if ($chown_root eq "1") {
                    system("/usr/sbin/chown", "0:0", $tmp_rec);
                }
                rename($tmp_rec, $receipt_path) or unlink($tmp_rec);
            } else {
                unlink($tmp_rec);
            }
        }
    }
}

exit(0);
"#;

const ELEVATED_GLOBAL_CLI_UNINSTALL_PERL: &str = r#"
use strict;
use warnings;
use Errno qw(ENOENT ENOTDIR);
use Fcntl qw(:DEFAULT :flock :mode);
use File::Basename qw(basename dirname);
use File::Path qw(remove_tree);
use Cwd qw(abs_path);
use JSON::PP qw(decode_json);

umask 022;

my (
    $global_root,
    $remove_contents,
    $enforce_from,
    $expected_uid,
    $chown_root,
    $is_macos,
    @rest_args
) = @ARGV;

my @link_args = ();
my @check_candidates = ();
my $in_candidates = 0;
for my $arg (@rest_args) {
    if (!$in_candidates && $arg eq "--candidates") {
        $in_candidates = 1;
        next;
    }
    if ($in_candidates) {
        push @check_candidates, $arg;
    } else {
        push @link_args, $arg;
    }
}

sub fail {
    my ($code, $msg) = @_;
    print STDERR "$msg\n";
    exit($code);
}

my %SAFE_RO_ACL_PERMS = map { $_ => 1 } qw(
    read list search execute readattr readextattr readsecurity
    file_inherit directory_inherit limit_inherit only_inherit
);

sub starts_with_ancestor {
    my ($path, $ancestor) = @_;
    return 1 if $ancestor eq "/";
    return 1 if $path eq $ancestor;
    return ($path =~ /^\Q$ancestor\E\//) ? 1 : 0;
}

sub collect_prefixes {
    my ($path) = @_;
    my @out = ("/");
    my @parts = grep { length($_) > 0 } split(/\//, $path);
    my $acc = "";
    for my $part (@parts) {
        $acc .= "/$part";
        push @out, $acc;
    }
    return @out;
}

sub inspect_macos_acl_safe {
    my ($path) = @_;
    return (1, "") unless $is_macos eq "1";
    open(my $fh, "-|", "/bin/ls", "-ld", "-e", "--", $path)
        or return (0, "Unsafe global managed CLI directory: failed to inspect macOS ACLs for $path");
    my @raw_lines = <$fh>;
    close($fh)
        or return (0, "Unsafe global managed CLI directory: macOS ACL inspection failed for $path");
    my @lines = grep { length($_) > 0 } map { s/^\s+|\s+$//gr } @raw_lines;
    return (0, "Unsafe global managed CLI directory: empty macOS ACL output for $path")
        unless @lines > 0;
    for my $i (1 .. $#lines) {
        my $line = $lines[$i];
        $line =~ /^(\d+):\s+(.+)$/
            or return (0, "Unsafe global managed CLI directory: unrecognized macOS ACL format on $path");
        my @toks = split(/\s+/, $2);
        return (0, "Unsafe global managed CLI directory: malformed macOS ACL entry on $path")
            if @toks < 3;
        my $perms_str = pop @toks;
        my $action = pop @toks;
        return (0, "Unsafe global managed CLI directory: unrecognized macOS ACL action on $path")
            unless ($action eq "allow" || $action eq "deny");
        next if $action eq "deny";
        pop @toks if (@toks > 0 && $toks[-1] eq "inherited");
        my $principal = join(" ", @toks);
        return (0, "Unsafe global managed CLI directory: missing macOS ACL principal on $path")
            if $principal eq "";
        next if ($expected_uid == 0 && $principal eq "user:root");
        my @perms = split(/,/, $perms_str);
        return (0, "Unsafe global managed CLI directory: empty macOS ACL permissions on $path")
            unless @perms > 0;
        for my $p (@perms) {
            if (!$SAFE_RO_ACL_PERMS{$p}) {
                return (0, "Unsafe global managed CLI directory macOS ACL on $path ($principal allow $perms_str)");
            }
        }
    }
    return (1, "");
}

sub inspect_posix_and_acl_safe {
    my ($path, $symlink_ok) = @_;
    my @st = lstat($path);
    return (0, "Unsafe global managed CLI directory: failed to lstat $path") unless @st;
    my ($mode, $uid) = ($st[2], $st[4]);
    my $is_link = S_ISLNK($mode);
    return (0, "Unsafe global managed CLI directory: symlink component at $path")
        if (!$symlink_ok && $is_link);
    if (starts_with_ancestor($path, $enforce_from)) {
        if ($uid != $expected_uid) {
            return (0, "Unsafe global managed CLI directory ownership on $path (uid $uid != $expected_uid)");
        }
        if (!$is_link && (($mode & 022) != 0)) {
            return (0, "Unsafe global managed CLI directory permissions on $path");
        }
        my ($acl_ok, $acl_err) = inspect_macos_acl_safe($path);
        return (0, $acl_err) unless $acl_ok;
    }
    return (1, "");
}

sub is_posix_and_acl_safe {
    my ($path, $symlink_ok) = @_;
    my ($ok, undef) = inspect_posix_and_acl_safe($path, $symlink_ok);
    return $ok;
}

sub check_posix_and_acl {
    my ($path, $symlink_ok) = @_;
    my ($ok, $err) = inspect_posix_and_acl_safe($path, $symlink_ok);
    fail(73, $err) unless $ok;
}

sub is_dir_chain_safe {
    my ($dir, $check_security) = @_;
    for my $prefix (collect_prefixes($dir)) {
        my @st = lstat($prefix);
        if (@st) {
            return 0 if (S_ISLNK($st[2]) || !S_ISDIR($st[2]));
            if ($check_security && !is_posix_and_acl_safe($prefix, 0)) {
                return 0;
            }
        } elsif ($!{ENOENT}) {
            last;
        } else {
            return 0;
        }
    }
    return 1;
}

sub verify_dir_chain_safe {
    my ($dir, $check_security) = @_;
    for my $prefix (collect_prefixes($dir)) {
        my @st = lstat($prefix);
        if (@st) {
            if (S_ISLNK($st[2]) || !S_ISDIR($st[2])) {
                fail(73, "Parent path is not a real directory: $prefix");
            }
            if ($check_security) {
                check_posix_and_acl($prefix, 0);
            }
        } elsif ($!{ENOENT}) {
            last;
        } else {
            fail(73, "Failed to inspect parent directory $prefix: $!");
        }
    }
}

sub path_inside_root {
    my ($candidate, $root, $root_abs) = @_;
    return 0 unless defined($candidate);
    return 1 if ($candidate eq $root || index($candidate, "$root/") == 0);
    if (defined($root_abs)) {
        return 1 if ($candidate eq $root_abs || index($candidate, "$root_abs/") == 0);
    }
    return 0;
}

sub has_valid_version_dir {
    my ($root) = @_;
    my $vdir = "$root/versions";
    opendir(my $vdh, $vdir) or return 0;
    while (my $entry = readdir($vdh)) {
        next if ($entry eq "." || $entry eq "..");
        my $vp = "$vdir/$entry";
        my @vst = lstat($vp);
        next unless (@vst && !S_ISLNK($vst[2]) && S_ISDIR($vst[2]));
        my $bin = "$vp/bin/alibai";
        my @bst = lstat($bin);
        if (@bst && !S_ISLNK($bst[2]) && S_ISREG($bst[2]) && (($bst[2] & 0111) != 0)) {
            closedir($vdh);
            return 1;
        }
    }
    closedir($vdh);
    return 0;
}

# Strict 1:1 parity with Rust `validate_global_managed_cli(..., probe_versions = false)`:
# requires safe real-directory ancestor chain, safe `current` symlink, safe `versions` /
# `versions/<ver>` / `versions/<ver>/bin` / `versions/<ver>/bin/alibai` (non-symlink,
# expected_uid, mode & 0o022 == 0, safe macOS ACLs, execute bit mode & 0o111 != 0), and
# safe `versions/<ver>/metadata.json` when present. Returns canonical binary path or undef.
sub validate_global_managed_current_bin {
    my ($root) = @_;
    return undef unless is_dir_chain_safe($root, 1);
    my @rst = lstat($root);
    return undef unless (@rst && !S_ISLNK($rst[2]) && S_ISDIR($rst[2]));

    my $cur = "$root/current";
    my @cst = lstat($cur);
    return undef unless (@cst && S_ISLNK($cst[2]));
    return undef unless is_posix_and_acl_safe($cur, 1);

    my $vdir = "$root/versions";
    my @vst = lstat($vdir);
    return undef unless (@vst && !S_ISLNK($vst[2]) && S_ISDIR($vst[2]));
    return undef unless is_posix_and_acl_safe($vdir, 0);

    my $vc = abs_path($vdir);
    my $bin = abs_path($cur);
    return undef unless (defined($vc) && defined($bin));
    return undef unless index($bin, "$vc/") == 0;
    my $rel = substr($bin, length("$vc/"));
    return undef unless $rel =~ /^([^\/]+)\/bin\/alibai$/;
    my $ver = $1;
    return undef if ($ver eq "" || $ver eq "." || $ver eq "..");

    my $ver_dir = "$vdir/$ver";
    my $bin_dir = "$ver_dir/bin";
    my $exe_path = "$bin_dir/alibai";
    for my $d ($ver_dir, $bin_dir) {
        my @dst = lstat($d);
        return undef unless (@dst && !S_ISLNK($dst[2]) && S_ISDIR($dst[2]));
        return undef unless is_posix_and_acl_safe($d, 0);
    }
    my @bst = lstat($exe_path);
    return undef unless (@bst && !S_ISLNK($bst[2]) && S_ISREG($bst[2]) && (($bst[2] & 0111) != 0));
    return undef unless is_posix_and_acl_safe($exe_path, 0);
    my $exe_abs = abs_path($exe_path);
    return undef unless (defined($exe_abs) && $exe_abs eq $bin);

    my $vmeta_path = "$ver_dir/metadata.json";
    if (my @mst = lstat($vmeta_path)) {
        return undef unless (!S_ISLNK($mst[2]) && S_ISREG($mst[2]));
        return undef unless is_posix_and_acl_safe($vmeta_path, 0);
    }
    return $bin;
}

sub current_raw_target_is_managed_version_bin {
    my ($cur_raw, $root, $root_abs) = @_;
    return 0 unless (defined($cur_raw) && $cur_raw ne "" && $cur_raw !~ m{/$});
    for my $prefix ($root, $root_abs) {
        next unless (defined($prefix) && $prefix ne "");
        if ($cur_raw =~ /^\Q$prefix\E\/versions\/([^\/]+)\/bin\/alibai$/) {
            my $ver = $1;
            return 1 if ($ver ne "" && $ver ne "." && $ver ne "..");
        }
    }
    if ($cur_raw =~ /^versions\/([^\/]+)\/bin\/alibai$/) {
        my $ver = $1;
        return 1 if ($ver ne "" && $ver ne "." && $ver ne "..");
    }
    return 0;
}

sub slots_refer_to_same_path {
    my ($a, $b) = @_;
    return 0 unless (defined($a) && defined($b) && $a ne "" && $b ne "");
    return 1 if $a eq $b;
    my $ba = basename($a);
    my $bb = basename($b);
    return 0 unless ($ba eq $bb);
    my $pa = abs_path(dirname($a));
    my $pb = abs_path(dirname($b));
    return (defined($pa) && defined($pb) && $pa eq $pb) ? 1 : 0;
}

sub global_receipt_matches_link {
    my ($root, $link_path, $actual_raw) = @_;
    my $rpath = "$root/receipt.json";
    my @rst = lstat($rpath);
    return 0 unless (@rst && !S_ISLNK($rst[2]) && S_ISREG($rst[2]) && $rst[7] <= 65536);
    return 0 unless is_posix_and_acl_safe($rpath, 0);
    sysopen(my $rfh, $rpath, O_RDONLY | O_NOFOLLOW) or return 0;
    my @fst = stat($rfh);
    if (!@fst || !S_ISREG($fst[2]) || $fst[0] != $rst[0] || $fst[1] != $rst[1] || $fst[7] > 65536) {
        close($rfh);
        return 0;
    }
    binmode($rfh);
    my $raw = "";
    my $n = read($rfh, $raw, 65537);
    close($rfh);
    return 0 unless (defined($n) && $n <= 65536);
    my $parsed = eval { decode_json($raw) };
    return 0 unless (defined($parsed) && ref($parsed) eq "HASH");
    my $rec_link = $parsed->{linkPath};
    my $rec_target = $parsed->{targetPath};
    return 0 unless (defined($rec_link) && !ref($rec_link) && defined($rec_target) && !ref($rec_target));
    return (slots_refer_to_same_path($link_path, $rec_link) && $rec_target eq $actual_raw) ? 1 : 0;
}

# Strict 1:1 parity with Rust `is_proven_standalone_slot_link`:
# NEVER accepts path-prefix-only or raw-parent-only matches!
# - Live link: MUST resolve to the strictly validated global standalone binary.
# - Dangling link: MUST single-hop directly to the exact `<global_root>/current` symlink inode
#   (verified via `lstat` `(dev, ino)` + safe ownership/POSIX/ACL), whose own target strictly
#   points to `<global_root>/versions/<ver>/bin/alibai`, AND MUST match the authenticated
#   root-owned/POSIX/ACL-safe `<global_root>/receipt.json`.
sub is_proven_standalone_slot_link {
    my ($link_path, $actual_raw, $root, $root_abs) = @_;
    return 0 unless is_dir_chain_safe($root, 1);
    return 0 unless is_posix_and_acl_safe($link_path, 1);

    my $valid_bin = validate_global_managed_current_bin($root);
    my $resolved_link = abs_path($link_path);
    if (defined($resolved_link)) {
        return (defined($valid_bin) && $resolved_link eq $valid_bin) ? 1 : 0;
    }

    return 0 unless (defined($actual_raw) && $actual_raw ne "" && $actual_raw !~ m{/$} && defined($root_abs));
    my $hop = ($actual_raw =~ m{^/}) ? $actual_raw : (dirname($link_path) . "/" . $actual_raw);
    my ($hop_parent, $hop_base) = ($hop =~ m{^(.*)/([^/]+)$});
    return 0 unless (defined($hop_base) && $hop_base eq "current");
    $hop_parent = "/" if (!defined($hop_parent) || $hop_parent eq "");
    my $hop_parent_abs = abs_path($hop_parent);
    return 0 unless (defined($hop_parent_abs) && $hop_parent_abs eq $root_abs);

    my $cur_path = "$root/current";
    my @cst = lstat($cur_path);
    return 0 unless (@cst && S_ISLNK($cst[2]));
    return 0 unless is_posix_and_acl_safe($cur_path, 1);

    my @hst = lstat($hop);
    return 0 unless (@hst && S_ISLNK($hst[2]) && $hst[0] == $cst[0] && $hst[1] == $cst[1]);

    my $cur_raw = readlink($cur_path);
    return 0 unless current_raw_target_is_managed_version_bin($cur_raw, $root, $root_abs);

    return global_receipt_matches_link($root, $link_path, $actual_raw);
}

# Acquire the shared stable global scope flock with identical POSIX + macOS ACL + lock identity checks!
# NEVER unlink `<global_root>/.lock` and NEVER delete `<global_root>` itself!
my $enforce_global_security = (defined($global_root) && $global_root ne "") ? 1 : 0;
my $lock_fh;
if ($enforce_global_security) {
    verify_dir_chain_safe($global_root, 1);
    for my $prefix (collect_prefixes($global_root)) {
        if (!lstat($prefix)) {
            mkdir($prefix, 0755)
                or fail(1, "Failed to create global managed directory $prefix: $!");
            chmod(0755, $prefix)
                or fail(1, "Failed to set permissions on $prefix: $!");
            if ($chown_root eq "1") {
                system("/usr/sbin/chown", "0:0", $prefix) == 0
                    or fail(1, "Failed to set root ownership on $prefix");
            }
        }
    }
    verify_dir_chain_safe($global_root, 1);
    my $lock_path = "$global_root/.lock";
    if (my @kst = lstat($lock_path)) {
        if (S_ISLNK($kst[2]) || !S_ISREG($kst[2])) {
            fail(73, "Unsafe global managed CLI directory: scope lock is not a regular file");
        }
        check_posix_and_acl($lock_path, 0);
    }
    my $lock_existed = lstat($lock_path) ? 1 : 0;
    sysopen($lock_fh, $lock_path, O_RDWR | O_CREAT | O_NOFOLLOW, 0600)
        or fail(73, "Failed to open global CLI scope lock $lock_path: $!");
    my @lst = stat($lock_fh);
    if (!@lst || !S_ISREG($lst[2])) {
        close($lock_fh);
        fail(73, "Global CLI scope lock is not a regular file");
    }
    if (!$lock_existed) {
        chmod(0600, $lock_fh) or fail(1, "Failed to chmod global CLI scope lock");
        if ($chown_root eq "1") {
            system("/usr/sbin/chown", "0:0", $lock_path) == 0
                or fail(1, "Failed to chown global CLI scope lock");
        }
        @lst = stat($lock_fh);
    }
    check_posix_and_acl($lock_path, 0);
    flock($lock_fh, LOCK_EX)
        or fail(1, "Failed to acquire exclusive global CLI scope lock: $!");
    my @dst = lstat($lock_path);
    if (!@dst || S_ISLNK($dst[2]) || !S_ISREG($dst[2])
        || $dst[0] != $lst[0] || $dst[1] != $lst[1]) {
        close($lock_fh);
        fail(73, "Unsafe global managed CLI directory: scope lock identity changed while acquiring lock");
    }
    check_posix_and_acl($lock_path, 0);
    verify_dir_chain_safe($global_root, 1);
}

# Remove each proven app-owned symlink ONLY if its target still matches inside the lock.
# Track proven standalone-CLI reference removals separately from bundled-CLI symlink removals so
# removing a bundled symlink alone NEVER unlocks pruning valid versions behind a broken `current`!
my $root_abs_for_links = ($enforce_global_security && lstat($global_root)) ? abs_path($global_root) : undef;
my $removed_links_count = 0;
my $removed_standalone_links_count = 0;
my $i = 0;
while ($i + 1 < scalar(@link_args)) {
    my $link_path = $link_args[$i];
    my $expected_raw = $link_args[$i + 1];
    $i += 2;
    verify_dir_chain_safe(dirname($link_path), $enforce_global_security);
    my @st = lstat($link_path);
    if (!@st) {
        next if $!{ENOENT};
        fail(1, "Failed to inspect $link_path: $!");
    }
    if (!S_ISLNK($st[2])) {
        fail(75, "Target CLI link replaced by non-symlink; refusing to remove");
    }
    my $actual_raw = readlink($link_path);
    if (!defined($actual_raw) || $actual_raw ne $expected_raw) {
        fail(75, "Target CLI link changed before uninstall; refusing to remove");
    }
    my $is_standalone_ref = 0;
    if ($enforce_global_security) {
        $is_standalone_ref = is_proven_standalone_slot_link(
            $link_path,
            $actual_raw,
            $global_root,
            $root_abs_for_links,
        );
    }
    unlink($link_path) or fail(1, "Failed to remove CLI symlink $link_path: $!");
    $removed_links_count++;
    $removed_standalone_links_count++ if $is_standalone_ref;
}

# Before clearing standalone CLI contents inside global_root, RE-VERIFY INSIDE THE LOCK that:
# 1. ZERO remaining external candidate links reference global_root (or fail inspection)
# 2. `current` is NOT broken while valid versions exist without a proven STANDALONE reference removal
# Protect valid versions & managed files whenever external references cannot be safely ruled out!
if ($remove_contents eq "1" && $enforce_global_security) {
    my @rst = lstat($global_root);
    if (@rst) {
        if (S_ISLNK($rst[2]) || !S_ISDIR($rst[2])) {
            fail(73, "Refusing to clean non-directory global CLI root");
        }
        my $root_abs = abs_path($global_root);
        for my $cand (@check_candidates) {
            my @cst = lstat($cand);
            if (!@cst) {
                next if ($!{ENOENT} || $!{ENOTDIR});
                fail(79, "Protected global CLI managed directory because external link $cand could not be inspected");
            }
            if (S_ISLNK($cst[2])) {
                my $raw = readlink($cand);
                if (!defined($raw)) {
                    fail(79, "Protected global CLI managed directory because external symlink $cand could not be read");
                }
                if (path_inside_root($raw, $global_root, $root_abs)) {
                    fail(79, "Protected global CLI managed directory because external link $cand still references it");
                }
                my $resolved = abs_path($cand);
                if (defined($resolved)) {
                    if (path_inside_root($resolved, $global_root, $root_abs)) {
                        fail(79, "Protected global CLI managed directory because external link $cand resolves into it");
                    }
                } else {
                    # Dangling symlink remaining on disk: protect managed root if target mentions alibai/managed root.
                    if ($raw =~ /alibai/i) {
                        fail(79, "Protected global CLI managed directory because uncertain dangling link $cand remains");
                    }
                }
            }
        }
        if (lstat("$global_root/.pending-swap.json")) {
            fail(79, "Protected global CLI managed directory because an unresolved pending swap journal exists");
        }
        if (has_valid_version_dir($global_root) && !defined(validate_global_managed_current_bin($global_root)) && $removed_standalone_links_count == 0) {
            fail(79, "Protected global CLI managed directory because current pointer is broken or unsafe while valid versions exist without removing a proven standalone CLI slot");
        }

        opendir(my $dh, $global_root)
            or fail(1, "Failed to read global CLI root $global_root: $!");
        my @entries = readdir($dh);
        closedir($dh);
        for my $entry (@entries) {
            next if ($entry eq "." || $entry eq ".." || $entry eq ".lock");
            my $p = "$global_root/$entry";
            my @est = lstat($p);
            next unless @est;
            if (!S_ISLNK($est[2]) && S_ISDIR($est[2])) {
                remove_tree($p, { safe => 0, error => \my $err });
                if ($err && @$err) {
                    fail(1, "Failed to remove global CLI directory $p");
                }
            } else {
                unlink($p) or fail(1, "Failed to remove global CLI entry $p: $!");
            }
        }
    }
}

exit(0);
"#;

/// Builds the hardened elevated root command for installing or updating the
/// global standalone CLI into a root-owned managed directory.
/// Guarantees integrity through the final privileged write:
/// 1. Proves POSIX ownership/mode AND macOS ACL safety across EVERY directory in BOTH the
///    external global slot ancestor chain AND the global managed path ancestor chain (plus
///    all existing managed entries) BEFORE any mkdir/chmod/chown/mutation.
/// 2. Serializes all global scope operations with a kernel `flock` on `<global_root>/.lock`.
/// 3. Reconciles prior crash drift from immutable `versions/<ver>/metadata.json`, re-verifies
///    slot/current/receipt commitment AND strict monotonic version upgrade inside the lock.
/// 4. Ingests the staged archive via `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, `fstat` regular-file
///    & `(dev, ino)` identity check, strict byte cap, and single-stream SHA-256 verification
///    into a `0700` root-owned directory before extracting.
/// 5. Extracts with archive permission/ownership/ACL/xattr/fflags restoration disabled, then
///    verifies the ENTIRE extracted tree (file types, paths, POSIX modes, root ownership,
///    macOS ACLs, required assets, and binary SHA-256) and writes immutable `metadata.json`
///    BEFORE promoting or activating.
/// 6. Publishes via a single atomic pointer flip (`current` / `active_link`) while checking
///    the untouched receipt commitment right before flip, and retains the previous version.
pub(crate) fn build_elevated_global_cli_update_shell_command(
    req: &ElevatedGlobalCliUpdateRequest<'_>,
) -> Result<String, String> {
    let validated_link =
        validate_elevated_link_path_with_policy(req.active_link, req.allow_override_for_qa)?;
    let validated_global_root = validate_global_managed_root_path_with_policy(
        req.global_managed_root,
        req.allow_override_for_qa,
    )?;
    let validated_staged_archive = normalize_strict_absolute_path(req.staged_archive_path)?;

    let is_valid_hex_sha = |s: &str| {
        s.len() == 64
            && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            && !s.bytes().all(|b| b == b'0')
    };
    if !is_valid_hex_sha(req.expected_archive_sha256) {
        return Err("Invalid expected archive SHA-256 digest.".to_owned());
    }
    if !is_valid_hex_sha(req.expected_binary_sha256) {
        return Err("Invalid expected binary SHA-256 digest.".to_owned());
    }
    if req.expected_archive_size == 0
        || req.max_archive_bytes == 0
        || req.expected_archive_size > req.max_archive_bytes
        || req.max_archive_bytes > 200 * 1024 * 1024
    {
        return Err("Invalid staged archive size bounds.".to_owned());
    }
    if req.version_dir_name.is_empty()
        || !req
            .version_dir_name
            .bytes()
            .all(|b| b.is_ascii_digit() || b == b'.')
    {
        return Err(format!(
            "Invalid standalone CLI version directory name: {}",
            req.version_dir_name
        ));
    }
    if !req.expected_active_version.is_empty()
        && !req
            .expected_active_version
            .bytes()
            .all(|b| b.is_ascii_digit() || b == b'.')
    {
        return Err(format!(
            "Invalid expected active CLI version: {}",
            req.expected_active_version
        ));
    }
    if req.unique_suffix.is_empty()
        || !req
            .unique_suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("Invalid temporary staging suffix.".to_owned());
    }

    // Prove full POSIX + macOS ACL safety of BOTH external link chain and managed tree BEFORE building/running!
    verify_global_link_path_safe(&validated_link, req.ownership_policy)?;
    verify_global_managed_tree_safe(
        &validated_global_root,
        Some(req.version_dir_name),
        req.ownership_policy,
    )?;

    let expected_link_str = req.expected_link.raw_target.to_string_lossy();
    if expected_link_str.is_empty()
        || expected_link_str.contains('\0')
        || expected_link_str.contains('\n')
        || expected_link_str.contains('\r')
    {
        return Err("Invalid expected external symlink target.".to_owned());
    }
    let (exp_cur_raw, exp_cur_dev, exp_cur_ino) = if req.already_points_to_managed_current {
        let cur = req.expected_current.as_ref().ok_or_else(|| {
            "Missing expected current symlink identity for global standalone upgrade.".to_owned()
        })?;
        let cur_str = cur.raw_target.to_string_lossy();
        if cur_str.is_empty()
            || cur_str.contains('\0')
            || cur_str.contains('\n')
            || cur_str.contains('\r')
        {
            return Err("Invalid expected managed current symlink target.".to_owned());
        }
        (cur.raw_target.to_path_buf(), cur.dev, cur.ino)
    } else {
        (PathBuf::new(), 0u64, 0u64)
    };

    let (exp_rec_mode, exp_rec_dev, exp_rec_ino, exp_rec_sha) = match req.expected_receipt {
        ExpectedReceiptState::Absent => ("absent", 0u64, 0u64, ""),
        ExpectedReceiptState::Present { dev, ino, sha256 } => {
            if !is_valid_hex_sha(sha256) {
                return Err("Invalid expected receipt SHA-256 digest.".to_owned());
            }
            ("present", dev, ino, sha256)
        }
    };

    if req.version_metadata_json_content.contains('\0')
        || req.state_json_content.contains('\0')
        || req.receipt_json_content.contains('\0')
    {
        return Err("Metadata payload contains forbidden NUL byte.".to_owned());
    }

    let enforce_from = normalize_strict_absolute_path(&req.ownership_policy.enforce_from_ancestor)?;
    let is_macos_flag = if cfg!(target_os = "macos") { "1" } else { "0" };
    let already_points_flag = if req.already_points_to_managed_current {
        "1"
    } else {
        "0"
    };
    let chown_root_flag = if req.ownership_policy.chown_to_root {
        "1"
    } else {
        "0"
    };

    let args: Vec<String> = vec![
        shell_quote(&validated_link),
        shell_quote(req.expected_link.raw_target),
        shell_quote(Path::new(&req.expected_link.dev.to_string())),
        shell_quote(Path::new(&req.expected_link.ino.to_string())),
        shell_quote(Path::new(already_points_flag)),
        shell_quote(&exp_cur_raw),
        shell_quote(Path::new(&exp_cur_dev.to_string())),
        shell_quote(Path::new(&exp_cur_ino.to_string())),
        shell_quote(Path::new(exp_rec_mode)),
        shell_quote(Path::new(&exp_rec_dev.to_string())),
        shell_quote(Path::new(&exp_rec_ino.to_string())),
        shell_quote(Path::new(exp_rec_sha)),
        shell_quote(Path::new(req.expected_active_version)),
        shell_quote(&validated_global_root),
        shell_quote(&enforce_from),
        shell_quote(Path::new(&req.ownership_policy.expected_uid.to_string())),
        shell_quote(Path::new(chown_root_flag)),
        shell_quote(&validated_staged_archive),
        shell_quote(Path::new(&req.expected_archive_dev.to_string())),
        shell_quote(Path::new(&req.expected_archive_ino.to_string())),
        shell_quote(Path::new(&req.expected_archive_size.to_string())),
        shell_quote(Path::new(&req.max_archive_bytes.to_string())),
        shell_quote(Path::new(req.expected_archive_sha256)),
        shell_quote(Path::new(req.expected_binary_sha256)),
        shell_quote(Path::new(req.version_dir_name)),
        shell_quote(Path::new(req.version_metadata_json_content)),
        shell_quote(Path::new(req.state_json_content)),
        shell_quote(Path::new(req.receipt_json_content)),
        shell_quote(Path::new(req.unique_suffix)),
        shell_quote(Path::new(is_macos_flag)),
    ];

    Ok(format!(
        "/usr/bin/perl -e {} -- {}",
        shell_quote(Path::new(ELEVATED_GLOBAL_CLI_UPDATE_PERL)),
        args.join(" ")
    ))
}

/// Builds a hardened elevated root Perl command for reconciling post-flip crashed global
/// standalone CLI metadata (`state.json` AND `receipt.json`) strictly from immutable
/// `versions/<live_ver>/metadata.json`, holding `<global_root>/.lock` with full POSIX/ACL/identity
/// checks and verifying external link + `current` commitment before writing.
pub(crate) fn build_elevated_global_cli_reconcile_shell_command(
    active_link: &Path,
    global_managed_root: &Path,
    ownership_policy: &GlobalRootOwnershipPolicy,
    allow_override_for_qa: bool,
) -> Result<String, String> {
    let validated_link =
        validate_elevated_link_path_with_policy(active_link, allow_override_for_qa)?;
    let validated_global_root = validate_global_managed_root_path_with_policy(
        global_managed_root,
        allow_override_for_qa,
    )?;

    verify_global_link_path_safe(&validated_link, ownership_policy)?;
    verify_global_managed_tree_safe(&validated_global_root, None, ownership_policy)?;

    let validated = validate_global_managed_cli(
        Some(&validated_global_root),
        ownership_policy,
        false,
    )
    .ok_or_else(|| {
        format!(
            "Global managed CLI at {} could not be verified for metadata recovery.",
            validated_global_root.display()
        )
    })?;

    let (live_ver, immutable_meta) =
        load_live_version_dir_and_metadata(&validated_global_root, &validated, Some(ownership_policy))
            .ok_or_else(|| {
                "Could not resolve live global CLI version directory for metadata recovery."
                    .to_owned()
            })?;
    if immutable_meta.is_none() {
        return Err(format!(
            "Immutable version metadata for global CLI v{live_ver} is missing or invalid."
        ));
    }
    if live_ver.is_empty() || !live_ver.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return Err(format!("Invalid live global CLI version '{live_ver}'."));
    }

    let link_meta = fs::symlink_metadata(&validated_link).map_err(|err| {
        format!(
            "Failed to inspect global CLI link {} for recovery: {err}",
            validated_link.display()
        )
    })?;
    if !link_meta.file_type().is_symlink() {
        return Err(format!(
            "Global CLI path {} is not a symlink.",
            validated_link.display()
        ));
    }
    let link_raw = fs::read_link(&validated_link).map_err(|err| {
        format!(
            "Failed to read global CLI symlink {}: {err}",
            validated_link.display()
        )
    })?;
    if link_raw != validated.current_link
        || !points_to_canonical_target(&validated_link, &validated.canonical_bin)
    {
        return Err(format!(
            "Global CLI link {} is not published to {}.",
            validated_link.display(),
            validated.current_link.display()
        ));
    }
    #[cfg(unix)]
    let (link_dev, link_ino) = {
        use std::os::unix::fs::MetadataExt;
        (link_meta.dev(), link_meta.ino())
    };
    #[cfg(not(unix))]
    let (link_dev, link_ino) = (0u64, 0u64);

    let cur_meta = fs::symlink_metadata(&validated.current_link).map_err(|err| {
        format!(
            "Failed to inspect global current symlink {}: {err}",
            validated.current_link.display()
        )
    })?;
    if !cur_meta.file_type().is_symlink() {
        return Err("Global current pointer is not a symlink.".to_owned());
    }
    let cur_raw = fs::read_link(&validated.current_link).map_err(|err| {
        format!(
            "Failed to read global current symlink {}: {err}",
            validated.current_link.display()
        )
    })?;
    #[cfg(unix)]
    let (cur_dev, cur_ino) = {
        use std::os::unix::fs::MetadataExt;
        (cur_meta.dev(), cur_meta.ino())
    };
    #[cfg(not(unix))]
    let (cur_dev, cur_ino) = (0u64, 0u64);

    let receipt_payload = CliInstallReceipt {
        link_path: validated_link.display().to_string(),
        target_path: validated.current_link.display().to_string(),
    };
    let receipt_json = serde_json::to_string_pretty(&receipt_payload)
        .map_err(|err| format!("Failed to serialize global CLI receipt: {err}"))?;

    let enforce_from = normalize_strict_absolute_path(&ownership_policy.enforce_from_ancestor)?;
    let chown_root_flag = if ownership_policy.chown_to_root {
        "1"
    } else {
        "0"
    };
    let is_macos_flag = if cfg!(target_os = "macos") { "1" } else { "0" };

    let args: Vec<String> = vec![
        shell_quote(&validated_link),
        shell_quote(&link_raw),
        shell_quote(Path::new(&link_dev.to_string())),
        shell_quote(Path::new(&link_ino.to_string())),
        shell_quote(&cur_raw),
        shell_quote(Path::new(&cur_dev.to_string())),
        shell_quote(Path::new(&cur_ino.to_string())),
        shell_quote(Path::new(&live_ver)),
        shell_quote(&validated_global_root),
        shell_quote(&enforce_from),
        shell_quote(Path::new(&ownership_policy.expected_uid.to_string())),
        shell_quote(Path::new(chown_root_flag)),
        shell_quote(Path::new(&receipt_json)),
        shell_quote(Path::new(is_macos_flag)),
    ];

    Ok(format!(
        "/usr/bin/perl -e {} -- {}",
        shell_quote(Path::new(ELEVATED_GLOBAL_CLI_RECONCILE_PERL)),
        args.join(" ")
    ))
}

/// Builds a hardened elevated root Perl command for installing, repairing, or switching
/// the global bundled CLI symlink while holding the shared stable `<global_root>/.lock`
/// (with full POSIX + macOS ACL + lock-file identity checks) and updating
/// `<global_root>/receipt.json` inside that same lock.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_elevated_install_shell_command_with_scope_lock(
    link_path: &Path,
    sidecar_canonical: &Path,
    expectation: &ElevatedTargetExpectation,
    unique_suffix: &str,
    global_managed_root: Option<&Path>,
    ownership_policy: &GlobalRootOwnershipPolicy,
    allow_override_for_qa: bool,
) -> Result<String, String> {
    let validated_link = validate_elevated_link_path_with_policy(link_path, allow_override_for_qa)?;
    let validated_sidecar = normalize_strict_absolute_path(sidecar_canonical)?;
    if unique_suffix.is_empty()
        || !unique_suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("Invalid temporary link suffix.".to_owned());
    }

    let validated_global_root = match global_managed_root {
        Some(gr) => {
            let vgr = validate_global_managed_root_path_with_policy(gr, allow_override_for_qa)?;
            verify_global_link_path_safe(&validated_link, ownership_policy)?;
            verify_global_managed_tree_safe(&vgr, None, ownership_policy)?;
            Some(vgr)
        }
        None => None,
    };

    let (exp_kind, exp_raw, exp_dev, exp_ino) = match expectation {
        ElevatedTargetExpectation::Absent => ("absent", PathBuf::new(), 0u64, 0u64),
        ElevatedTargetExpectation::Symlink { raw_target } => {
            let raw_str = raw_target.to_string_lossy();
            if raw_str.contains('\0') || raw_str.contains('\n') || raw_str.contains('\r') {
                return Err("Expected symlink target contains forbidden control characters.".to_owned());
            }
            ("symlink", raw_target.clone(), 0u64, 0u64)
        }
        ElevatedTargetExpectation::RegularFile { dev, ino } => {
            ("regular", PathBuf::new(), *dev, *ino)
        }
    };

    let receipt_json = if validated_global_root.is_some() {
        let receipt_payload = CliInstallReceipt {
            link_path: validated_link.display().to_string(),
            target_path: validated_sidecar.display().to_string(),
        };
        serde_json::to_string_pretty(&receipt_payload)
            .map_err(|err| format!("Failed to serialize global CLI receipt: {err}"))?
    } else {
        String::new()
    };

    let enforce_from = normalize_strict_absolute_path(&ownership_policy.enforce_from_ancestor)?;
    let chown_root_flag = if ownership_policy.chown_to_root {
        "1"
    } else {
        "0"
    };
    let is_macos_flag = if cfg!(target_os = "macos") { "1" } else { "0" };
    let global_root_arg = validated_global_root
        .as_deref()
        .unwrap_or_else(|| Path::new(""));

    let args: Vec<String> = vec![
        shell_quote(&validated_link),
        shell_quote(&validated_sidecar),
        shell_quote(Path::new(exp_kind)),
        shell_quote(&exp_raw),
        shell_quote(Path::new(&exp_dev.to_string())),
        shell_quote(Path::new(&exp_ino.to_string())),
        shell_quote(Path::new(unique_suffix)),
        shell_quote(global_root_arg),
        shell_quote(&enforce_from),
        shell_quote(Path::new(&ownership_policy.expected_uid.to_string())),
        shell_quote(Path::new(chown_root_flag)),
        shell_quote(Path::new(&receipt_json)),
        shell_quote(Path::new(is_macos_flag)),
    ];

    Ok(format!(
        "/usr/bin/perl -e {} -- {}",
        shell_quote(Path::new(ELEVATED_GLOBAL_CLI_INSTALL_PERL)),
        args.join(" ")
    ))
}

/// Builds a hardened elevated root command for removing proven app-owned global CLI symlinks
/// and/or clearing standalone CLI contents inside `<global_root>`, while holding the shared
/// stable `<global_root>/.lock` (with identical POSIX + macOS ACL + lock-file identity checks),
/// re-verifying all external candidate references inside the lock before deleting managed files,
/// and preserving `<global_root>` and `.lock` (same inode!).
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_elevated_uninstall_shell_command_with_policy_and_lock(
    links_to_remove: &[(PathBuf, PathBuf)],
    candidates_to_recheck: &[PathBuf],
    global_managed_root_for_lock: Option<&Path>,
    remove_global_managed_contents: bool,
    ownership_policy: &GlobalRootOwnershipPolicy,
    allow_override_for_qa: bool,
) -> Result<String, String> {
    if links_to_remove.is_empty() && !(remove_global_managed_contents && global_managed_root_for_lock.is_some()) {
        return Err("Nothing to remove in elevated uninstall.".to_owned());
    }

    let validated_global_root = match global_managed_root_for_lock {
        Some(gr) => {
            let vgr = validate_global_managed_root_path_with_policy(gr, allow_override_for_qa)?;
            verify_global_managed_tree_safe(&vgr, None, ownership_policy)?;
            Some(vgr)
        }
        None => None,
    };

    let mut validated_links: Vec<(PathBuf, PathBuf)> = Vec::with_capacity(links_to_remove.len());
    for (link_path, expected_raw_target) in links_to_remove {
        let validated_link =
            validate_elevated_link_path_with_policy(link_path, allow_override_for_qa)?;
        if validated_global_root.is_some() {
            verify_global_link_path_safe(&validated_link, ownership_policy)?;
        }
        let raw_str = expected_raw_target.to_string_lossy();
        if raw_str.is_empty()
            || raw_str.contains('\0')
            || raw_str.contains('\n')
            || raw_str.contains('\r')
        {
            return Err("Expected symlink target contains forbidden control characters.".to_owned());
        }
        validated_links.push((validated_link, expected_raw_target.clone()));
    }

    let enforce_from = normalize_strict_absolute_path(&ownership_policy.enforce_from_ancestor)?;
    let chown_root_flag = if ownership_policy.chown_to_root {
        "1"
    } else {
        "0"
    };
    let remove_flag = if remove_global_managed_contents {
        "1"
    } else {
        "0"
    };
    let is_macos_flag = if cfg!(target_os = "macos") { "1" } else { "0" };
    let global_root_arg = validated_global_root
        .as_deref()
        .unwrap_or_else(|| Path::new(""));

    let mut args: Vec<String> = vec![
        shell_quote(global_root_arg),
        shell_quote(Path::new(remove_flag)),
        shell_quote(&enforce_from),
        shell_quote(Path::new(&ownership_policy.expected_uid.to_string())),
        shell_quote(Path::new(chown_root_flag)),
        shell_quote(Path::new(is_macos_flag)),
    ];
    for (link_path, expected_raw_target) in &validated_links {
        args.push(shell_quote(link_path));
        args.push(shell_quote(expected_raw_target));
    }
    args.push(shell_quote(Path::new("--candidates")));
    for cand in candidates_to_recheck {
        let cand_str = cand.to_string_lossy();
        if cand.is_absolute()
            && !cand_str.contains('\0')
            && !cand_str.contains('\n')
            && !cand_str.contains('\r')
        {
            args.push(shell_quote(cand));
        }
    }

    Ok(format!(
        "/usr/bin/perl -e {} -- {}",
        shell_quote(Path::new(ELEVATED_GLOBAL_CLI_UNINSTALL_PERL)),
        args.join(" ")
    ))
}

#[cfg(test)]
pub fn uninstall_cli_with_receipt(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    receipt: Option<&CliInstallReceipt>,
    probe_versions: bool,
) -> CliUninstallResult {
    uninstall_cli_with_managed_root(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        None,
        receipt,
        probe_versions,
    )
}

#[allow(clippy::too_many_arguments)]
#[cfg(test)]
pub(crate) fn uninstall_cli_with_managed_root(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    managed_root: Option<&Path>,
    receipt: Option<&CliInstallReceipt>,
    probe_versions: bool,
) -> CliUninstallResult {
    let global_policy = GlobalRootOwnershipPolicy::strict_root();
    uninstall_cli_with_roots_and_runner(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        current_home_dir().as_deref(),
        managed_root,
        None,
        &global_policy,
        receipt,
        None,
        false,
        false,
        false,
        probe_versions,
        |_| ElevatedExecResult::Failed("elevation disabled".to_owned()),
    )
}

#[allow(clippy::too_many_arguments)]
#[cfg(test)]
pub(crate) fn uninstall_cli_with_roots_and_runner<F>(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    user_managed_root: Option<&Path>,
    global_managed_root: Option<&Path>,
    global_ownership_policy: &GlobalRootOwnershipPolicy,
    receipt: Option<&CliInstallReceipt>,
    global_receipt: Option<&CliInstallReceipt>,
    is_admin_user: bool,
    elevate: bool,
    allow_override_for_qa: bool,
    probe_versions: bool,
    run_elevated: F,
) -> CliUninstallResult
where
    F: FnOnce(&str) -> ElevatedExecResult,
{
    uninstall_cli_with_roots_receipt_path_and_runner(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        home,
        user_managed_root,
        global_managed_root,
        global_ownership_policy,
        receipt,
        global_receipt,
        None,
        is_admin_user,
        elevate,
        allow_override_for_qa,
        probe_versions,
        run_elevated,
    )
}

#[cfg(test)]
static TEST_AFTER_UNINSTALL_LOCK_HOOK: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>> =
    std::sync::Mutex::new(None);

#[cfg(test)]
pub(crate) fn set_test_after_uninstall_lock_hook(hook: Box<dyn FnOnce() + Send>) {
    *TEST_AFTER_UNINSTALL_LOCK_HOOK.lock().unwrap() = Some(hook);
}

#[cfg(test)]
fn run_test_after_uninstall_lock_hook() {
    let hook = TEST_AFTER_UNINSTALL_LOCK_HOOK.lock().unwrap().take();
    if let Some(cb) = hook {
        cb();
    }
}

enum UninstallScopeAuth {
    /// Verified scope lock is actively held (or legacy test helper without managed root);
    /// direct in-process mutations in this scope are authorized.
    Locked(Option<ScopeFileLock>),
    /// Global scope requires root elevation; zero unprivileged mutations are allowed,
    /// only elevated execution inside the Perl script's own verified `flock`.
    ElevatedOnly,
    /// Lock acquisition was skipped (no initial work) or failed; ZERO writes or mutations
    /// are permitted in this scope throughout the entire uninstall operation.
    Disallowed,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn uninstall_cli_with_roots_receipt_path_and_runner<F>(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    home: Option<&Path>,
    user_managed_root: Option<&Path>,
    global_managed_root: Option<&Path>,
    global_ownership_policy: &GlobalRootOwnershipPolicy,
    receipt: Option<&CliInstallReceipt>,
    global_receipt: Option<&CliInstallReceipt>,
    user_receipt_path_to_clear: Option<&Path>,
    is_admin_user: bool,
    elevate: bool,
    allow_override_for_qa: bool,
    probe_versions: bool,
    run_elevated: F,
) -> CliUninstallResult
where
    F: FnOnce(&str) -> ElevatedExecResult,
{
    let mut candidates: Vec<PathBuf> = Vec::new();
    candidates.push(target_link.to_path_buf());
    for dir in collect_search_dirs_with_extra(path_dirs, extra_dirs) {
        let candidate = dir.join("alibai");
        if candidates
            .iter()
            .any(|existing| paths_refer_to_same_slot(existing, &candidate))
        {
            continue;
        }
        candidates.push(candidate);
    }

    let mut removed = Vec::new();
    let mut skipped = Vec::new();
    let mut failed = Vec::new();

    let path_present_or_inaccessible = |p: &Path| -> bool {
        !matches!(
            fs::symlink_metadata(p),
            Err(ref err)
                if err.kind() == ErrorKind::NotFound || err.kind() == ErrorKind::NotADirectory
        )
    };

    // Acquire the shared stable user-scope lock FAIL-CLOSED BEFORE inspecting or mutating any
    // user-scope link, managed directory contents, or receipt! If lock acquisition is skipped
    // (no initial work) OR fails, `user_auth` stays `Disallowed` so ZERO writes/deletes can
    // EVER occur in user scope throughout the entire uninstall operation!
    let has_user_work = user_managed_root.is_some_and(path_present_or_inaccessible)
        || user_receipt_path_to_clear.is_some_and(path_present_or_inaccessible)
        || candidates.iter().any(|c| {
            path_present_or_inaccessible(c)
                && classify_cli_link_scope(c, home, global_managed_root) == CliInstallScope::User
        });
    let mut user_pending_swap_unresolved = false;
    let mut user_auth = if has_user_work {
        match user_managed_root {
            Some(umr) => match ScopeFileLock::acquire_checked(umr, None) {
                Ok(lock) => {
                    if matches!(
                        recover_pending_external_swap_locked(umr),
                        PendingSwapRecoveryOutcome::Unresolved { .. }
                    ) {
                        user_pending_swap_unresolved = true;
                    }
                    UninstallScopeAuth::Locked(Some(lock))
                }
                Err(err) => {
                    failed.push(CliCleanupFailedItem {
                        path: managed_cli_lock_path(umr).display().to_string(),
                        code: if err.permission_denied {
                            "permission_denied"
                        } else {
                            "failed"
                        }
                        .to_owned(),
                        error: err.message,
                        manual_command: None,
                    });
                    UninstallScopeAuth::Disallowed
                }
            },
            None => {
                #[cfg(test)]
                {
                    UninstallScopeAuth::Locked(None)
                }
                #[cfg(not(test))]
                {
                    UninstallScopeAuth::Disallowed
                }
            }
        }
    } else {
        UninstallScopeAuth::Disallowed
    };

    // Acquire the shared stable global-scope lock FAIL-CLOSED before any unprivileged global
    // mutation! When `elevate == true` and the global `.lock` requires root (`PermissionDenied`),
    // defer ALL global link & managed-root removals to the elevated Perl script (which acquires
    // the exact same `<global_root>/.lock` with identical POSIX + ACL + identity verification!).
    // If lock acquisition is skipped (no initial work) OR fails for any non-permission reason,
    // `global_auth` stays `Disallowed` so ZERO global-scope writes/mutations can EVER occur!
    let has_global_work = global_managed_root.is_some_and(path_present_or_inaccessible)
        || candidates.iter().any(|c| {
            path_present_or_inaccessible(c)
                && classify_cli_link_scope(c, home, global_managed_root) == CliInstallScope::Global
        });
    let mut global_auth = if has_global_work {
        match global_managed_root {
            Some(gmr) => match ScopeFileLock::acquire_checked(gmr, Some(global_ownership_policy)) {
                Ok(lock) => UninstallScopeAuth::Locked(Some(lock)),
                Err(err) if err.permission_denied && elevate && is_admin_user => {
                    UninstallScopeAuth::ElevatedOnly
                }
                Err(err) => {
                    failed.push(CliCleanupFailedItem {
                        path: managed_cli_lock_path(gmr).display().to_string(),
                        code: if err.permission_denied {
                            "permission_denied"
                        } else {
                            "failed"
                        }
                        .to_owned(),
                        error: err.message,
                        manual_command: if err.permission_denied {
                            Some(format_manual_dir_uninstall_command(gmr))
                        } else {
                            None
                        },
                    });
                    UninstallScopeAuth::Disallowed
                }
            },
            None => {
                #[cfg(test)]
                {
                    UninstallScopeAuth::Locked(None)
                }
                #[cfg(not(test))]
                {
                    UninstallScopeAuth::Disallowed
                }
            }
        }
    } else {
        UninstallScopeAuth::Disallowed
    };

    #[cfg(test)]
    run_test_after_uninstall_lock_hook();

    let user_mutations_allowed = matches!(user_auth, UninstallScopeAuth::Locked(_));
    let global_mutations_allowed = !matches!(global_auth, UninstallScopeAuth::Disallowed);
    let global_elevated_only = matches!(global_auth, UninstallScopeAuth::ElevatedOnly);

    // Re-read receipts inside the acquired lock so concurrent updates/repairs are visible.
    let effective_user_receipt_owned = if user_mutations_allowed {
        user_receipt_path_to_clear.and_then(load_cli_install_receipt_from_path)
    } else {
        None
    };
    let effective_user_receipt = effective_user_receipt_owned.as_ref().or(receipt);
    let effective_global_receipt_owned = if global_mutations_allowed {
        global_managed_root.and_then(|gr| {
            load_global_cli_install_receipt_with_policy(gr, global_ownership_policy)
                .ok()
                .flatten()
        })
    } else {
        None
    };
    let effective_global_receipt = effective_global_receipt_owned.as_ref().or(global_receipt);

    let sidecar_canonical = validate_bundled_sidecar(sidecar_bin, false)
        .ok()
        .map(|(canonical, _)| canonical);
    let user_managed_canonical =
        validate_managed_cli(user_managed_root, false).map(|m| m.canonical_bin);
    let global_managed_canonical =
        validate_global_managed_cli(global_managed_root, global_ownership_policy, false)
            .map(|m| m.canonical_bin);
    let user_managed_root_canon = user_managed_root.and_then(|mr| fs::canonicalize(mr).ok());
    let global_managed_root_canon = global_managed_root.and_then(|mr| fs::canonicalize(mr).ok());

    let mut failed_depends_on_user_managed = false;
    let mut failed_depends_on_global_managed = false;
    let mut uncertain_user_skipped = user_pending_swap_unresolved;
    let mut uncertain_global_skipped = false;
    let mut removed_user_standalone_link = false;
    let mut removed_global_standalone_link = false;
    let mut pending_elevated_links: Vec<(PathBuf, PathBuf, PathBuf)> = Vec::new();

    for candidate in &candidates {
        let candidate_scope = classify_cli_link_scope(candidate, home, global_managed_root);
        if candidate_scope == CliInstallScope::User && !user_mutations_allowed {
            continue;
        }
        if candidate_scope == CliInstallScope::Global && !global_mutations_allowed {
            continue;
        }

        let meta = match fs::symlink_metadata(candidate) {
            Ok(meta) => meta,
            Err(err)
                if err.kind() == ErrorKind::NotFound || err.kind() == ErrorKind::NotADirectory =>
            {
                continue;
            }
            Err(err) if err.kind() == ErrorKind::PermissionDenied => {
                if candidate_scope == CliInstallScope::User {
                    failed_depends_on_user_managed = true;
                } else {
                    failed_depends_on_global_managed = true;
                }
                failed.push(CliCleanupFailedItem {
                    path: candidate.display().to_string(),
                    code: "permission_denied".to_owned(),
                    error: format!("Permission denied accessing {}: {err}", candidate.display()),
                    manual_command: Some(format_manual_uninstall_command(candidate)),
                });
                continue;
            }
            Err(err) => {
                if candidate_scope == CliInstallScope::User {
                    failed_depends_on_user_managed = true;
                } else {
                    failed_depends_on_global_managed = true;
                }
                failed.push(CliCleanupFailedItem {
                    path: candidate.display().to_string(),
                    code: "failed".to_owned(),
                    error: format!("Failed to inspect {}: {err}", candidate.display()),
                    manual_command: None,
                });
                continue;
            }
        };

        if meta.file_type().is_symlink() {
            match probe_cli_symlink_ownership(
                candidate,
                candidate_scope,
                sidecar_canonical.as_deref(),
                user_managed_canonical.as_deref(),
                global_managed_canonical.as_deref(),
                effective_user_receipt,
                effective_global_receipt,
            ) {
                SymlinkOwnershipProbe::Disappeared => continue,
                SymlinkOwnershipProbe::AccessError(err) => {
                    if candidate_scope == CliInstallScope::User {
                        failed_depends_on_user_managed = true;
                    } else {
                        failed_depends_on_global_managed = true;
                    }
                    let is_perm = err.kind() == ErrorKind::PermissionDenied;
                    failed.push(CliCleanupFailedItem {
                        path: candidate.display().to_string(),
                        code: if is_perm { "permission_denied" } else { "failed" }.to_owned(),
                        error: if is_perm {
                            format!(
                                "Permission denied verifying symlink target for {}: {err}",
                                candidate.display()
                            )
                        } else {
                            format!(
                                "Failed to verify symlink target for {}: {err}",
                                candidate.display()
                            )
                        },
                        manual_command: if is_perm {
                            Some(format_manual_uninstall_command(candidate))
                        } else {
                            None
                        },
                    });
                    continue;
                }
                SymlinkOwnershipProbe::OwnedLive(proven_target)
                | SymlinkOwnershipProbe::OwnedDanglingReceipt(proven_target) => {
                    // Re-verify immediately before unlinking to defend against concurrent replacement.
                    let raw_target = match fs::read_link(candidate) {
                        Ok(raw) => raw,
                        Err(_) => continue,
                    };
                    let still_owned = matches!(
                        fs::symlink_metadata(candidate),
                        Ok(ref current_meta) if current_meta.file_type().is_symlink()
                    ) && matches!(
                        probe_cli_symlink_ownership(
                            candidate,
                            candidate_scope,
                            sidecar_canonical.as_deref(),
                            user_managed_canonical.as_deref(),
                            global_managed_canonical.as_deref(),
                            effective_user_receipt,
                            effective_global_receipt,
                        ),
                        SymlinkOwnershipProbe::OwnedLive(_)
                            | SymlinkOwnershipProbe::OwnedDanglingReceipt(_)
                    );
                    if !still_owned {
                        if candidate_scope == CliInstallScope::User {
                            uncertain_user_skipped = true;
                        } else {
                            uncertain_global_skipped = true;
                        }
                        skipped.push(CliCleanupSkippedItem {
                            path: candidate.display().to_string(),
                            target: describe_existing_target(candidate)
                                .map(|p| p.display().to_string()),
                            reason: CliCleanupItemReason::OwnershipUncertain,
                        });
                        continue;
                    }
                    // Conservative dependency check (protects managed roots on removal failure).
                    let may_depend_on_user_managed = user_managed_canonical
                        .as_deref()
                        .is_some_and(|mc| proven_target == mc)
                        || user_managed_root.is_some_and(|mr| {
                            proven_target.starts_with(mr) || raw_target.starts_with(mr)
                        })
                        || user_managed_root_canon.as_deref().is_some_and(|mrc| {
                            proven_target.starts_with(mrc) || raw_target.starts_with(mrc)
                        });
                    let may_depend_on_global_managed = global_managed_canonical
                        .as_deref()
                        .is_some_and(|mc| proven_target == mc)
                        || global_managed_root.is_some_and(|mr| {
                            proven_target.starts_with(mr) || raw_target.starts_with(mr)
                        })
                        || global_managed_root_canon.as_deref().is_some_and(|mrc| {
                            proven_target.starts_with(mrc) || raw_target.starts_with(mrc)
                        });
                    // Strict deletion-exception proof (1:1 parity with elevated Perl uninstall):
                    // NEVER unlocks broken-`current` pruning from path-prefix-only matches!
                    let proven_user_standalone_slot = user_managed_root.is_some_and(|mr| {
                        is_proven_standalone_slot_link(
                            candidate,
                            &raw_target,
                            mr,
                            user_managed_canonical.as_deref(),
                            None,
                            effective_user_receipt,
                        )
                    });
                    let proven_global_standalone_slot = global_managed_root.is_some_and(|mr| {
                        is_proven_standalone_slot_link(
                            candidate,
                            &raw_target,
                            mr,
                            global_managed_canonical.as_deref(),
                            Some(global_ownership_policy),
                            None,
                        )
                    });

                    // NEVER remove a global link unprivileged when we do not hold the global lock!
                    if candidate_scope == CliInstallScope::Global && global_elevated_only {
                        if elevate
                            && is_admin_user
                            && validate_elevated_link_path_with_policy(
                                candidate,
                                allow_override_for_qa,
                            )
                            .is_ok()
                        {
                            if proven_global_standalone_slot {
                                removed_global_standalone_link = true;
                            }
                            pending_elevated_links.push((
                                candidate.clone(),
                                raw_target,
                                proven_target,
                            ));
                        } else {
                            if may_depend_on_global_managed {
                                failed_depends_on_global_managed = true;
                            }
                            failed.push(CliCleanupFailedItem {
                                path: candidate.display().to_string(),
                                code: "permission_denied".to_owned(),
                                error: format!(
                                    "Administrator permission is required to remove {}.",
                                    candidate.display()
                                ),
                                manual_command: Some(format_manual_uninstall_command(candidate)),
                            });
                        }
                        continue;
                    }

                    match fs::remove_file(candidate) {
                        Ok(()) => {
                            if proven_user_standalone_slot {
                                removed_user_standalone_link = true;
                            }
                            if proven_global_standalone_slot {
                                removed_global_standalone_link = true;
                            }
                            removed.push(CliCleanupRemovedItem {
                                path: candidate.display().to_string(),
                                target: Some(proven_target.display().to_string()),
                            });
                        }
                        Err(err) if err.kind() == ErrorKind::NotFound => {}
                        Err(err) if err.kind() == ErrorKind::PermissionDenied => {
                            if elevate
                                && is_admin_user
                                && validate_elevated_link_path_with_policy(
                                    candidate,
                                    allow_override_for_qa,
                                )
                                .is_ok()
                            {
                                if proven_global_standalone_slot {
                                    removed_global_standalone_link = true;
                                }
                                pending_elevated_links.push((
                                    candidate.clone(),
                                    raw_target,
                                    proven_target,
                                ));
                            } else {
                                if may_depend_on_user_managed {
                                    failed_depends_on_user_managed = true;
                                }
                                if may_depend_on_global_managed {
                                    failed_depends_on_global_managed = true;
                                }
                                failed.push(CliCleanupFailedItem {
                                    path: candidate.display().to_string(),
                                    code: "permission_denied".to_owned(),
                                    error: format!(
                                        "Permission denied removing {}: {err}",
                                        candidate.display()
                                    ),
                                    manual_command: Some(format_manual_uninstall_command(
                                        candidate,
                                    )),
                                });
                            }
                        }
                        Err(err) => {
                            if may_depend_on_user_managed {
                                failed_depends_on_user_managed = true;
                            }
                            if may_depend_on_global_managed {
                                failed_depends_on_global_managed = true;
                            }
                            failed.push(CliCleanupFailedItem {
                                path: candidate.display().to_string(),
                                code: "failed".to_owned(),
                                error: format!("Failed to remove {}: {err}", candidate.display()),
                                manual_command: None,
                            });
                        }
                    }
                    continue;
                }
                SymlinkOwnershipProbe::NotOwned { target, dangling } => {
                    let reason = if dangling || sidecar_canonical.is_none() {
                        CliCleanupItemReason::OwnershipUncertain
                    } else {
                        match classify_existing_cli_with_context(
                            candidate,
                            target.as_deref(),
                            user_managed_root,
                            global_managed_root,
                            effective_user_receipt,
                            effective_global_receipt,
                        ) {
                            ExistingCliKind::Npm => CliCleanupItemReason::SeparateNpmCli,
                            ExistingCliKind::BrokenAppSymlink => {
                                CliCleanupItemReason::OwnershipUncertain
                            }
                            ExistingCliKind::Other => {
                                let target_mentions_alibai = target.as_ref().is_some_and(|p| {
                                    p.to_string_lossy().to_ascii_lowercase().contains("alibai")
                                });
                                if target_mentions_alibai {
                                    CliCleanupItemReason::OwnershipUncertain
                                } else {
                                    CliCleanupItemReason::SeparateOtherCli
                                }
                            }
                        }
                    };
                    if reason == CliCleanupItemReason::OwnershipUncertain {
                        if candidate_scope == CliInstallScope::User {
                            uncertain_user_skipped = true;
                        } else {
                            uncertain_global_skipped = true;
                        }
                    }
                    skipped.push(CliCleanupSkippedItem {
                        path: candidate.display().to_string(),
                        target: target.map(|p| p.display().to_string()),
                        reason,
                    });
                    continue;
                }
            }
        }

        // Preserve any non-symlink binary/file and report its exact path & reason.
        let reason = match classify_existing_cli_with_context(
            candidate,
            None,
            user_managed_root,
            global_managed_root,
            effective_user_receipt,
            effective_global_receipt,
        ) {
            ExistingCliKind::Npm => CliCleanupItemReason::SeparateNpmCli,
            ExistingCliKind::BrokenAppSymlink => CliCleanupItemReason::OwnershipUncertain,
            ExistingCliKind::Other => CliCleanupItemReason::SeparateOtherCli,
        };
        if reason == CliCleanupItemReason::OwnershipUncertain {
            if candidate_scope == CliInstallScope::User {
                uncertain_user_skipped = true;
            } else {
                uncertain_global_skipped = true;
            }
        }
        skipped.push(CliCleanupSkippedItem {
            path: candidate.display().to_string(),
            target: None,
            reason,
        });
    }

    // Conservative protection check: NEVER clear a managed root if ANY remaining external link
    // could still reference it, if any uncertain link in its scope was skipped, OR if `current`
    // is broken while valid versions still exist and no proven standalone link was removed!
    let managed_root_must_be_protected = |root: &Path,
                                          is_global: bool,
                                          failed_dep: bool,
                                          uncertain_skipped: bool,
                                          removed_standalone: bool,
                                          pending_links: &[(PathBuf, PathBuf, PathBuf)]|
     -> bool {
        if failed_dep || uncertain_skipped {
            return true;
        }
        if fs::symlink_metadata(managed_cli_pending_swap_path(root)).is_ok() {
            return true;
        }
        let root_canon = fs::canonicalize(root).ok();
        let path_inside = |p: &Path| -> bool {
            p == root
                || p.starts_with(root)
                || root_canon
                    .as_ref()
                    .is_some_and(|rc| p == rc.as_path() || p.starts_with(rc))
        };
        for cand in &candidates {
            // Skip links that are explicitly scheduled for elevated removal in the same transaction.
            if is_global
                && pending_links
                    .iter()
                    .any(|(pl, _, _)| paths_refer_to_same_slot(pl, cand))
            {
                continue;
            }
            match fs::symlink_metadata(cand) {
                Err(err)
                    if err.kind() == ErrorKind::NotFound
                        || err.kind() == ErrorKind::NotADirectory => {}
                Err(_) => return true,
                Ok(m) if m.file_type().is_symlink() => {
                    let Ok(raw) = fs::read_link(cand) else {
                        return true;
                    };
                    if path_inside(&raw) {
                        return true;
                    }
                    match fs::canonicalize(cand) {
                        Ok(resolved) => {
                            if path_inside(&resolved) {
                                return true;
                            }
                        }
                        Err(err)
                            if err.kind() == ErrorKind::NotFound
                                || err.kind() == ErrorKind::NotADirectory =>
                        {
                            if raw.to_string_lossy().to_ascii_lowercase().contains("alibai") {
                                return true;
                            }
                        }
                        Err(_) => return true,
                    }
                }
                Ok(_) => {}
            }
        }
        let current_valid = if is_global {
            validate_global_managed_cli(Some(root), global_ownership_policy, false).is_some()
        } else {
            validate_managed_cli(Some(root), false).is_some()
        };
        if managed_root_has_valid_version(root) && !current_valid && !removed_standalone {
            return true;
        }
        false
    };

    // Clear user-managed standalone CLI contents ONLY while actively holding the verified user
    // scope lock AND zero remaining references / broken-current valid versions require protection!
    if matches!(user_auth, UninstallScopeAuth::Locked(Some(_))) {
        if let Some(root) = user_managed_root {
            if has_removable_managed_cli_entries(root) {
                if managed_root_must_be_protected(
                    root,
                    false,
                    failed_depends_on_user_managed,
                    uncertain_user_skipped,
                    removed_user_standalone_link,
                    &[],
                ) {
                    skipped.push(CliCleanupSkippedItem {
                        path: root.display().to_string(),
                        target: None,
                        reason: CliCleanupItemReason::OwnershipUncertain,
                    });
                } else {
                    match clear_managed_cli_contents_preserving_lock(root) {
                        Ok(true) => {
                            removed.push(CliCleanupRemovedItem {
                                path: root.display().to_string(),
                                target: None,
                            });
                        }
                        Ok(false) => {}
                        Err(err) if err.kind() == ErrorKind::NotFound => {}
                        Err(err) => {
                            failed.push(CliCleanupFailedItem {
                                path: root.display().to_string(),
                                code: if err.kind() == ErrorKind::PermissionDenied {
                                    "permission_denied"
                                } else {
                                    "failed"
                                }
                                .to_owned(),
                                error: format!(
                                    "Failed to remove managed standalone CLI contents in {}: {err}",
                                    root.display()
                                ),
                                manual_command: None,
                            });
                        }
                    }
                }
            }
        }
    }

    // Check if root-owned global managed CLI directory has removable standalone CLI contents.
    let mut pending_elevated_global_root: Option<PathBuf> = None;
    if global_mutations_allowed {
        if let Some(root) = global_managed_root {
            if has_removable_managed_cli_entries(root) {
                if managed_root_must_be_protected(
                    root,
                    true,
                    failed_depends_on_global_managed,
                    uncertain_global_skipped,
                    removed_global_standalone_link,
                    &pending_elevated_links,
                ) {
                    skipped.push(CliCleanupSkippedItem {
                        path: root.display().to_string(),
                        target: None,
                        reason: CliCleanupItemReason::OwnershipUncertain,
                    });
                } else if !pending_elevated_links.is_empty()
                    || global_elevated_only
                    || !is_path_writable(root)
                {
                    if elevate
                        && is_admin_user
                        && validate_global_managed_root_path_with_policy(
                            root,
                            allow_override_for_qa,
                        )
                        .is_ok()
                    {
                        pending_elevated_global_root = Some(root.to_path_buf());
                    } else {
                        failed.push(CliCleanupFailedItem {
                            path: root.display().to_string(),
                            code: "permission_denied".to_owned(),
                            error: format!(
                                "Administrator permission is required to remove global standalone CLI directory {}.",
                                root.display()
                            ),
                            manual_command: Some(format_manual_dir_uninstall_command(root)),
                        });
                    }
                } else if matches!(global_auth, UninstallScopeAuth::Locked(Some(_))) {
                    // Fail-closed: ONLY mutate unprivileged when actively holding the verified global lock!
                    match clear_managed_cli_contents_preserving_lock(root) {
                        Ok(true) => {
                            removed.push(CliCleanupRemovedItem {
                                path: root.display().to_string(),
                                target: None,
                            });
                        }
                        Ok(false) => {}
                        Err(err) if err.kind() == ErrorKind::NotFound => {}
                        Err(err) if err.kind() == ErrorKind::PermissionDenied => {
                            if elevate
                                && is_admin_user
                                && validate_global_managed_root_path_with_policy(
                                    root,
                                    allow_override_for_qa,
                                )
                                .is_ok()
                            {
                                pending_elevated_global_root = Some(root.to_path_buf());
                            } else {
                                failed.push(CliCleanupFailedItem {
                                    path: root.display().to_string(),
                                    code: "permission_denied".to_owned(),
                                    error: format!(
                                        "Permission denied removing global standalone CLI directory {}: {err}",
                                        root.display()
                                    ),
                                    manual_command: Some(format_manual_dir_uninstall_command(
                                        root,
                                    )),
                                });
                            }
                        }
                        Err(err) => {
                            failed.push(CliCleanupFailedItem {
                                path: root.display().to_string(),
                                code: "failed".to_owned(),
                                error: format!(
                                    "Failed to remove global standalone CLI directory {}: {err}",
                                    root.display()
                                ),
                                manual_command: None,
                            });
                        }
                    }
                }
            }
        }
    }

    // Release any unprivileged global scope lock before spawning the elevated Perl script,
    // which acquires the exact same `<global_root>/.lock` inside root!
    if let UninstallScopeAuth::Locked(ref mut lock) = global_auth {
        drop(lock.take());
    }

    // Run single hardened elevated uninstall script if any proven global link or global managed dir needs root.
    if global_mutations_allowed
        && (!pending_elevated_links.is_empty() || pending_elevated_global_root.is_some())
    {
        let link_pairs: Vec<(PathBuf, PathBuf)> = pending_elevated_links
            .iter()
            .map(|(link, raw, _)| (link.clone(), raw.clone()))
            .collect();
        let has_only_isolated_links = !link_pairs.is_empty()
            && link_pairs
                .iter()
                .all(|(link, _)| link != Path::new(DEFAULT_CLI_LINK_PATH));
        let lock_global_root = pending_elevated_global_root.as_deref().or_else(|| {
            global_managed_root.filter(|gr| {
                !(has_only_isolated_links && *gr == Path::new(DEFAULT_GLOBAL_MANAGED_CLI_DIR))
            })
        });
        match build_elevated_uninstall_shell_command_with_policy_and_lock(
            &link_pairs,
            &candidates,
            lock_global_root,
            pending_elevated_global_root.is_some(),
            global_ownership_policy,
            allow_override_for_qa,
        ) {
            Ok(shell_cmd) => match run_elevated(&shell_cmd) {
                ElevatedExecResult::Succeeded => {
                    for (link, _, proven_target) in &pending_elevated_links {
                        if fs::symlink_metadata(link).is_err() {
                            removed.push(CliCleanupRemovedItem {
                                path: link.display().to_string(),
                                target: Some(proven_target.display().to_string()),
                            });
                        } else {
                            failed.push(CliCleanupFailedItem {
                                path: link.display().to_string(),
                                code: "failed".to_owned(),
                                error: format!(
                                    "Administrator authorization completed, but {} still exists.",
                                    link.display()
                                ),
                                manual_command: Some(format_manual_uninstall_command(link)),
                            });
                        }
                    }
                    if let Some(ref root) = pending_elevated_global_root {
                        if !has_removable_managed_cli_entries(root) {
                            removed.push(CliCleanupRemovedItem {
                                path: root.display().to_string(),
                                target: None,
                            });
                        } else {
                            failed.push(CliCleanupFailedItem {
                                path: root.display().to_string(),
                                code: "failed".to_owned(),
                                error: format!(
                                    "Administrator authorization completed, but standalone CLI files in {} still exist.",
                                    root.display()
                                ),
                                manual_command: Some(format_manual_dir_uninstall_command(root)),
                            });
                        }
                    }
                }
                ElevatedExecResult::Canceled => {
                    for (link, _, _) in &pending_elevated_links {
                        failed.push(CliCleanupFailedItem {
                            path: link.display().to_string(),
                            code: "auth_canceled".to_owned(),
                            error: format!(
                                "Administrator authorization was canceled; {} was not removed.",
                                link.display()
                            ),
                            manual_command: Some(format_manual_uninstall_command(link)),
                        });
                    }
                    if let Some(ref root) = pending_elevated_global_root {
                        failed.push(CliCleanupFailedItem {
                            path: root.display().to_string(),
                            code: "auth_canceled".to_owned(),
                            error: format!(
                                "Administrator authorization was canceled; {} was not removed.",
                                root.display()
                            ),
                            manual_command: Some(format_manual_dir_uninstall_command(root)),
                        });
                    }
                }
                ElevatedExecResult::Failed(reason) => {
                    let protected_managed_root = reason
                        .to_ascii_lowercase()
                        .contains("protected global cli managed directory");
                    for (link, _, proven_target) in &pending_elevated_links {
                        if fs::symlink_metadata(link).is_err() {
                            removed.push(CliCleanupRemovedItem {
                                path: link.display().to_string(),
                                target: Some(proven_target.display().to_string()),
                            });
                        } else {
                            failed.push(CliCleanupFailedItem {
                                path: link.display().to_string(),
                                code: "failed".to_owned(),
                                error: reason.clone(),
                                manual_command: Some(format_manual_uninstall_command(link)),
                            });
                        }
                    }
                    if let Some(ref root) = pending_elevated_global_root {
                        if protected_managed_root {
                            skipped.push(CliCleanupSkippedItem {
                                path: root.display().to_string(),
                                target: None,
                                reason: CliCleanupItemReason::OwnershipUncertain,
                            });
                        } else {
                            failed.push(CliCleanupFailedItem {
                                path: root.display().to_string(),
                                code: "failed".to_owned(),
                                error: reason.clone(),
                                manual_command: Some(format_manual_dir_uninstall_command(root)),
                            });
                        }
                    }
                }
            },
            Err(reason) => {
                for (link, _, _) in &pending_elevated_links {
                    failed.push(CliCleanupFailedItem {
                        path: link.display().to_string(),
                        code: "failed".to_owned(),
                        error: reason.clone(),
                        manual_command: Some(format_manual_uninstall_command(link)),
                    });
                }
                if let Some(ref root) = pending_elevated_global_root {
                    failed.push(CliCleanupFailedItem {
                        path: root.display().to_string(),
                        code: "failed".to_owned(),
                        error: reason.clone(),
                        manual_command: Some(format_manual_dir_uninstall_command(root)),
                    });
                }
            }
        }
    }

    // Clear matching user receipt file ONLY while actively holding the verified user scope lock!
    if user_mutations_allowed {
        if let Some(rpath) = user_receipt_path_to_clear {
            if let Some(existing) = load_cli_install_receipt_from_path(rpath) {
                let rec_link = Path::new(&existing.link_path);
                let rec_target = Path::new(&existing.target_path);
                let matched_removed = removed
                    .iter()
                    .any(|item| paths_refer_to_same_slot(Path::new(&item.path), rec_link));
                let points_managed = user_managed_root
                    .is_some_and(|r| rec_target.starts_with(r))
                    || global_managed_root.is_some_and(|r| rec_target.starts_with(r));
                if matched_removed || (points_managed && fs::symlink_metadata(rec_link).is_err()) {
                    let _ = fs::remove_file(rpath);
                }
            }
        }
    }

    // Release user scope lock explicitly before final read-only status inspection.
    if let UninstallScopeAuth::Locked(ref mut lock) = user_auth {
        drop(lock.take());
    }

    let already_absent = removed.is_empty() && skipped.is_empty() && failed.is_empty();
    let refreshed_user_receipt = user_receipt_path_to_clear
        .and_then(load_cli_install_receipt_from_path);
    let refreshed_global_receipt = global_managed_root.and_then(|gr| {
        load_global_cli_install_receipt_with_policy(gr, global_ownership_policy)
            .ok()
            .flatten()
    });
    let status = inspect_cli_status_with_roots_receipt_and_reconcile(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        home,
        user_managed_root,
        global_managed_root,
        global_ownership_policy,
        refreshed_user_receipt.as_ref().or(receipt),
        refreshed_global_receipt.as_ref().or(global_receipt),
        user_receipt_path_to_clear,
        is_admin_user,
        probe_versions,
        user_mutations_allowed,
    );

    CliUninstallResult {
        removed,
        skipped,
        failed,
        already_absent,
        status,
    }
}

pub fn uninstall_current_cli_with_elevation(elevate: bool) -> CliUninstallResult {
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
    let global_receipt =
        load_global_cli_install_receipt_with_policy(&global_managed_root, &global_policy)
            .ok()
            .flatten();
    let is_admin_user = current_user_is_admin();

    uninstall_cli_with_roots_receipt_path_and_runner(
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
        is_admin_user,
        elevate,
        allow_elevated_override_path(),
        true,
        run_elevated_macos_cli_uninstall,
    )
}

#[allow(dead_code)]
pub fn uninstall_current_cli() -> CliUninstallResult {
    uninstall_current_cli_with_elevation(true)
}

pub fn dialog_copy(outcome: &InstallOutcome) -> (MessageDialogKind, String, String) {
    match outcome {
        InstallOutcome::Installed { link_path, .. } => (
            MessageDialogKind::Info,
            "Alibai Command Installed".to_owned(),
            format!(
                "Installed 'alibai' at {}.\n\nYou can now run 'alibai' from your terminal.",
                link_path.display()
            ),
        ),
        InstallOutcome::AlreadyInstalled { link_path } => (
            MessageDialogKind::Info,
            "'alibai' Command Already Installed".to_owned(),
            format!(
                "The 'alibai' command at {} already points to this Alibai app.",
                link_path.display()
            ),
        ),
        InstallOutcome::ExistingCommandFound {
            existing_path,
            resolved_target,
        } => {
            let target_note = match resolved_target {
                Some(target) => format!("\n(points to {})", target.display()),
                None => String::new(),
            };
            (
                MessageDialogKind::Warning,
                "Existing 'alibai' Command Found".to_owned(),
                format!(
                    "An existing 'alibai' command was found at:\n{}{target_note}\n\nAlibai did not overwrite it. Remove or unlink the existing command first if you want to use the bundled CLI.",
                    existing_path.display()
                ),
            )
        }
        InstallOutcome::PermissionDenied {
            link_path,
            manual_command,
            ..
        } => (
            MessageDialogKind::Warning,
            "Permission Needed to Install 'alibai'".to_owned(),
            format!(
                "Alibai could not write to {} because administrator permissions are required.\n\nRun this command in Terminal to install it:\n{manual_command}",
                link_path.display()
            ),
        ),
        InstallOutcome::SidecarMissing { reason } => (
            MessageDialogKind::Error,
            "Could Not Install 'alibai' Command".to_owned(),
            reason.clone(),
        ),
        InstallOutcome::Failed { message } => (
            MessageDialogKind::Error,
            "Could Not Install 'alibai' Command".to_owned(),
            message.clone(),
        ),
    }
}

#[allow(dead_code)]
pub fn install_cli_command_with_dialog<R: Runtime>(app: &AppHandle<R>) {
    let action = install_current_cli_with_options(CliInstallOptions::default());
    let outcome = match action.outcome {
        CliActionOutcomeKind::Installed
        | CliActionOutcomeKind::Repaired
        | CliActionOutcomeKind::Switched => InstallOutcome::Installed {
            link_path: PathBuf::from(&action.status.link_path),
            target: PathBuf::from(
                action
                    .status
                    .target_path
                    .as_deref()
                    .or(action.status.bundled_path.as_deref())
                    .unwrap_or(""),
            ),
        },
        CliActionOutcomeKind::AlreadyInstalled => InstallOutcome::AlreadyInstalled {
            link_path: PathBuf::from(&action.status.link_path),
        },
        CliActionOutcomeKind::ExistingCommandFound | CliActionOutcomeKind::PathConflict => {
            InstallOutcome::ExistingCommandFound {
                existing_path: PathBuf::from(
                    action
                        .status
                        .existing_path
                        .as_deref()
                        .unwrap_or(&action.status.link_path),
                ),
                resolved_target: action.status.target_path.as_deref().map(PathBuf::from),
            }
        }
        CliActionOutcomeKind::PermissionDenied => InstallOutcome::PermissionDenied {
            link_path: PathBuf::from(&action.status.link_path),
            target: PathBuf::from(action.status.bundled_path.as_deref().unwrap_or("")),
            manual_command: action
                .manual_command
                .unwrap_or_else(|| action.status.manual_install_command.clone()),
        },
        CliActionOutcomeKind::SidecarMissing => InstallOutcome::SidecarMissing {
            reason: action
                .message
                .or(action.status.error)
                .unwrap_or_else(|| "Bundled Alibai sidecar is missing.".to_owned()),
        },
        CliActionOutcomeKind::AuthCanceled | CliActionOutcomeKind::Failed => {
            InstallOutcome::Failed {
                message: action
                    .message
                    .unwrap_or_else(|| "Could not install 'alibai' command.".to_owned()),
            }
        }
    };

    let (kind, title, message) = dialog_copy(&outcome);
    app.dialog()
        .message(message)
        .title(title)
        .kind(kind)
        .show(|_| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "alibai-cli-install-test-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn create_fake_binary(path: &Path, content: &str) -> PathBuf {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        path.to_path_buf()
    }

    #[cfg(unix)]
    #[test]
    fn installs_fresh_symlink_and_is_idempotent() {
        let root = make_temp_dir("fresh");
        let sidecar = create_fake_binary(
            &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let bin_dir = root.join("local-bin");
        let target_link = bin_dir.join("alibai");

        let outcome = inspect_and_install(
            &target_link,
            &sidecar,
            std::slice::from_ref(&bin_dir),
            false,
        );
        assert_eq!(
            outcome,
            InstallOutcome::Installed {
                link_path: target_link.clone(),
                target: fs::canonicalize(&sidecar).unwrap(),
            }
        );
        assert_eq!(
            fs::canonicalize(&target_link).unwrap(),
            fs::canonicalize(&sidecar).unwrap()
        );

        let second = inspect_and_install(
            &target_link,
            &sidecar,
            std::slice::from_ref(&bin_dir),
            false,
        );
        assert_eq!(
            second,
            InstallOutcome::AlreadyInstalled {
                link_path: target_link.clone(),
            }
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_to_overwrite_existing_binary_or_npm_symlink() {
        let root = make_temp_dir("existing");
        let sidecar = create_fake_binary(
            &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let bin_dir = root.join("local-bin");
        let target_link = bin_dir.join("alibai");

        create_fake_binary(&target_link, "other-binary");
        let outcome = inspect_and_install(
            &target_link,
            &sidecar,
            std::slice::from_ref(&bin_dir),
            false,
        );
        assert_eq!(
            outcome,
            InstallOutcome::ExistingCommandFound {
                existing_path: target_link.clone(),
                resolved_target: None,
            }
        );
        assert_eq!(fs::read_to_string(&target_link).unwrap(), "other-binary");

        fs::remove_file(&target_link).unwrap();
        let npm_cli = create_fake_binary(
            &root.join("npm/lib/node_modules/alibai/dist/cli.js"),
            "#!/bin/sh\necho 0.9.4\n",
        );
        std::os::unix::fs::symlink(&npm_cli, &target_link).unwrap();

        let npm_outcome = inspect_and_install(
            &target_link,
            &sidecar,
            std::slice::from_ref(&bin_dir),
            false,
        );
        assert_eq!(
            npm_outcome,
            InstallOutcome::ExistingCommandFound {
                existing_path: target_link.clone(),
                resolved_target: Some(fs::canonicalize(&npm_cli).unwrap()),
            }
        );
        assert_eq!(
            fs::canonicalize(&target_link).unwrap(),
            fs::canonicalize(&npm_cli).unwrap()
        );

        fs::remove_file(&target_link).unwrap();
        let dangling = root.join("deleted/alibai");
        std::os::unix::fs::symlink(&dangling, &target_link).unwrap();
        let broken_outcome = inspect_and_install(
            &target_link,
            &sidecar,
            std::slice::from_ref(&bin_dir),
            false,
        );
        assert_eq!(
            broken_outcome,
            InstallOutcome::ExistingCommandFound {
                existing_path: target_link.clone(),
                resolved_target: Some(dangling.clone()),
            }
        );
        assert_eq!(fs::read_link(&target_link).unwrap(), dangling);

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn detects_existing_alibai_on_path_without_creating_shadow_symlink() {
        let root = make_temp_dir("path-conflict");
        let sidecar = create_fake_binary(
            &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let homebrew_bin = root.join("homebrew-bin");
        let npm_cli = create_fake_binary(
            &root.join("node_modules/alibai/dist/cli.js"),
            "#!/bin/sh\necho 0.9.4\n",
        );
        fs::create_dir_all(&homebrew_bin).unwrap();
        let homebrew_alibai = homebrew_bin.join("alibai");
        std::os::unix::fs::symlink(&npm_cli, &homebrew_alibai).unwrap();

        let target_bin = root.join("usr-local-bin");
        fs::create_dir_all(&target_bin).unwrap();
        let target_link = target_bin.join("alibai");

        let outcome = inspect_and_install(
            &target_link,
            &sidecar,
            &[homebrew_bin.clone(), target_bin.clone()],
            false,
        );
        assert_eq!(
            outcome,
            InstallOutcome::ExistingCommandFound {
                existing_path: homebrew_alibai,
                resolved_target: Some(fs::canonicalize(&npm_cli).unwrap()),
            }
        );
        assert!(fs::symlink_metadata(&target_link).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn reports_installed_bundled_when_bundled_link_wins_path_before_later_npm_install() {
        let root = make_temp_dir("bundled-wins-path");
        let sidecar = create_fake_binary(
            &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let first_bin = root.join("first-bin");
        let later_bin = root.join("later-npm-bin");
        fs::create_dir_all(&first_bin).unwrap();
        fs::create_dir_all(&later_bin).unwrap();

        let bundled_link = first_bin.join("alibai");
        std::os::unix::fs::symlink(&sidecar, &bundled_link).unwrap();

        let npm_cli = create_fake_binary(
            &root.join("node_modules/alibai/dist/cli.js"),
            "#!/bin/sh\necho 0.9.4\n",
        );
        let later_npm_link = later_bin.join("alibai");
        std::os::unix::fs::symlink(&npm_cli, &later_npm_link).unwrap();

        let status = inspect_cli_status(
            &bundled_link,
            Some(&sidecar),
            &[first_bin.clone(), later_bin.clone()],
            &[],
            true,
        );
        assert_eq!(status.status, CliStatusKind::InstalledBundled);
        assert_eq!(status.link_path, bundled_link.display().to_string());
        assert_eq!(
            status.shadowed_path.as_deref(),
            Some(later_npm_link.to_string_lossy().as_ref())
        );
        assert!(!status.path_conflict);

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_non_executable_or_invalid_bundled_sidecar_without_creating_symlink() {
        use std::os::unix::fs::PermissionsExt;

        let root = make_temp_dir("invalid-sidecar");
        let bin_dir = root.join("usr-local-bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let target_link = bin_dir.join("alibai");

        // Case 1: Non-executable regular file at sidecar path
        let non_exec = root.join("Alibai.app/Contents/MacOS/alibai-sidecar");
        fs::create_dir_all(non_exec.parent().unwrap()).unwrap();
        fs::write(&non_exec, "plain text not executable").unwrap();
        fs::set_permissions(&non_exec, fs::Permissions::from_mode(0o644)).unwrap();

        let res1 = install_or_switch_cli(
            &target_link,
            Some(&non_exec),
            std::slice::from_ref(&bin_dir),
            &[],
            false,
            false,
            true,
        );
        assert_eq!(res1.outcome, CliActionOutcomeKind::SidecarMissing);
        assert_eq!(res1.status.status, CliStatusKind::SidecarMissing);
        assert!(fs::symlink_metadata(&target_link).is_err());

        // Case 2: Executable script that fails `--version` check
        let bad_exec = create_fake_binary(
            &root.join("Broken.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho not-a-version\nexit 1\n",
        );
        let res2 = install_or_switch_cli(
            &target_link,
            Some(&bad_exec),
            std::slice::from_ref(&bin_dir),
            &[],
            false,
            false,
            true,
        );
        assert_eq!(res2.outcome, CliActionOutcomeKind::SidecarMissing);
        assert!(fs::symlink_metadata(&target_link).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn does_not_execute_arbitrary_unrecognized_other_binary_during_inspection() {
        let root = make_temp_dir("no-exec-other");
        let sidecar = create_fake_binary(
            &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let bin_dir = root.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let marker = root.join("executed-marker");
        let other_bin = create_fake_binary(
            &bin_dir.join("alibai"),
            &format!("#!/bin/sh\ntouch '{}'\necho 0.9.0\n", marker.display()),
        );

        let status = inspect_cli_status(
            &other_bin,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            true,
        );
        assert_eq!(status.status, CliStatusKind::ExistingOther);
        assert_eq!(status.existing_version, None);
        assert!(
            !marker.exists(),
            "inspect_cli_status must never execute unrecognized non-npm binaries"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn reports_permission_denied_with_manual_command_and_preserves_existing_link_atomically() {
        use std::os::unix::fs::PermissionsExt;

        let root = make_temp_dir("readonly");
        let sidecar = create_fake_binary(
            &root.join("App With Spaces.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let readonly_bin = root.join("readonly-bin");
        fs::create_dir_all(&readonly_bin).unwrap();
        let target_link = readonly_bin.join("alibai");

        // Fresh install permission denied via install_or_switch_cli
        fs::set_permissions(&readonly_bin, fs::Permissions::from_mode(0o555)).unwrap();
        let fresh_denied = install_or_switch_cli(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&readonly_bin),
            &[],
            false,
            false,
            true,
        );
        assert_eq!(fresh_denied.outcome, CliActionOutcomeKind::PermissionDenied);
        assert!(fresh_denied
            .manual_command
            .as_deref()
            .unwrap()
            .contains("sudo ln -s '"));

        // Broken app link repair permission denied preserves the original link untouched
        fs::set_permissions(&readonly_bin, fs::Permissions::from_mode(0o755)).unwrap();
        let old_target = root.join("Downloads/Alibai.app/Contents/MacOS/alibai-sidecar");
        std::os::unix::fs::symlink(&old_target, &target_link).unwrap();
        fs::set_permissions(&readonly_bin, fs::Permissions::from_mode(0o555)).unwrap();

        let repair_denied = install_or_switch_cli(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&readonly_bin),
            &[],
            false,
            true,
            true,
        );
        let _ = fs::set_permissions(&readonly_bin, fs::Permissions::from_mode(0o755));

        assert_eq!(repair_denied.outcome, CliActionOutcomeKind::PermissionDenied);
        assert!(repair_denied
            .manual_command
            .as_deref()
            .unwrap()
            .contains("sudo ln -sf '"));
        assert_eq!(fs::read_link(&target_link).unwrap(), old_target);

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn classifies_broken_app_symlink_and_repairs_it_in_one_step() {
        let root = make_temp_dir("broken-repair");
        let moved_sidecar = create_fake_binary(
            &root.join("Applications/Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let bin_dir = root.join("usr-local-bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let target_link = bin_dir.join("alibai");

        let old_target = root.join("Downloads/Alibai.app/Contents/MacOS/alibai-sidecar");
        std::os::unix::fs::symlink(&old_target, &target_link).unwrap();

        let status = inspect_cli_status(
            &target_link,
            Some(&moved_sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            true,
        );
        assert_eq!(status.status, CliStatusKind::BrokenSymlink);
        assert_eq!(status.existing_kind, Some(ExistingCliKind::BrokenAppSymlink));
        assert!(status.can_replace_directly);
        assert!(!status.path_conflict);
        assert_eq!(status.bundled_version.as_deref(), Some("0.10.0"));

        let non_replace = install_or_switch_cli(
            &target_link,
            Some(&moved_sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            false,
            false,
            true,
        );
        assert_eq!(non_replace.outcome, CliActionOutcomeKind::ExistingCommandFound);

        let repaired = install_or_switch_cli(
            &target_link,
            Some(&moved_sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            false,
            true,
            true,
        );
        assert_eq!(repaired.outcome, CliActionOutcomeKind::Repaired);
        assert_eq!(repaired.status.status, CliStatusKind::InstalledBundled);
        assert_eq!(
            fs::canonicalize(&target_link).unwrap(),
            fs::canonicalize(&moved_sidecar).unwrap()
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn distinguishes_direct_npm_switch_and_higher_precedence_path_conflict() {
        let root = make_temp_dir("npm-switch");
        let sidecar = create_fake_binary(
            &root.join("Applications/Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let npm_cli = create_fake_binary(
            &root.join("lib/node_modules/alibai/dist/cli.js"),
            "#!/bin/sh\necho 0.9.4\n",
        );
        let target_bin = root.join("usr-local-bin");
        let homebrew_bin = root.join("opt-homebrew-bin");
        fs::create_dir_all(&target_bin).unwrap();
        fs::create_dir_all(&homebrew_bin).unwrap();

        let target_link = target_bin.join("alibai");
        let homebrew_link = homebrew_bin.join("alibai");

        // Case A: Existing npm CLI in higher-precedence /opt/homebrew/bin
        std::os::unix::fs::symlink(&npm_cli, &homebrew_link).unwrap();
        let conflict_status = inspect_cli_status(
            &target_link,
            Some(&sidecar),
            &[homebrew_bin.clone(), target_bin.clone()],
            &[],
            true,
        );
        assert_eq!(conflict_status.status, CliStatusKind::ExistingNpm);
        assert_eq!(conflict_status.existing_version.as_deref(), Some("0.9.4"));
        assert_eq!(conflict_status.bundled_version.as_deref(), Some("0.10.0"));
        assert!(conflict_status.is_legacy_outdated);
        assert!(conflict_status.path_conflict);
        assert!(!conflict_status.can_replace_directly);

        let blocked = install_or_switch_cli(
            &target_link,
            Some(&sidecar),
            &[homebrew_bin.clone(), target_bin.clone()],
            &[],
            true,
            false,
            true,
        );
        assert_eq!(blocked.outcome, CliActionOutcomeKind::PathConflict);
        assert!(fs::symlink_metadata(&homebrew_link).is_ok());
        assert!(fs::symlink_metadata(&target_link).is_err());

        // Case B: Existing npm CLI at target_link itself -> explicit replace_existing=true switches atomically.
        fs::remove_file(&homebrew_link).unwrap();
        std::os::unix::fs::symlink(&npm_cli, &target_link).unwrap();
        let direct_status = inspect_cli_status(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&target_bin),
            &[],
            true,
        );
        assert_eq!(direct_status.status, CliStatusKind::ExistingNpm);
        assert!(!direct_status.path_conflict);
        assert!(direct_status.can_replace_directly);

        let untouched = install_or_switch_cli(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&target_bin),
            &[],
            false,
            false,
            true,
        );
        assert_eq!(untouched.outcome, CliActionOutcomeKind::ExistingCommandFound);
        assert_eq!(
            fs::canonicalize(&target_link).unwrap(),
            fs::canonicalize(&npm_cli).unwrap()
        );

        let switched = install_or_switch_cli(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&target_bin),
            &[],
            true,
            false,
            true,
        );
        assert_eq!(switched.outcome, CliActionOutcomeKind::Switched);
        assert_eq!(switched.status.status, CliStatusKind::InstalledBundled);
        assert_eq!(
            fs::canonicalize(&target_link).unwrap(),
            fs::canonicalize(&sidecar).unwrap()
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parses_semver_and_flags_legacy_pre_0_10_versions() {
        assert_eq!(parse_semver_tuple("0.10.0\n"), Some((0, 10, 0)));
        assert_eq!(parse_semver_tuple("alibai v0.9.4"), Some((0, 9, 4)));
        assert!(is_legacy_outdated_version(Some("0.9.4")));
        assert!(is_legacy_outdated_version(Some("0.9.9")));
        assert!(!is_legacy_outdated_version(Some("0.10.0")));
        assert!(!is_legacy_outdated_version(Some("1.0.0")));
        assert!(!is_legacy_outdated_version(None));
    }

    #[cfg(unix)]
    #[test]
    fn uninstalls_only_app_owned_cli_symlinks_and_preserves_separate_installs_with_reasons() {
        let root = make_temp_dir("uninstall-ownership");
        let sidecar = create_fake_binary(
            &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let other_app_sidecar = create_fake_binary(
            &root.join("Other/Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let npm_cli = create_fake_binary(
            &root.join("npm/lib/node_modules/alibai/dist/cli.js"),
            "#!/bin/sh\necho 0.10.0\n",
        );

        let usr_bin = root.join("usr-local-bin");
        let npm_bin = root.join("npm-bin");
        let other_bin = root.join("other-bin");
        let third_bin = root.join("third-bin");
        fs::create_dir_all(&usr_bin).unwrap();
        fs::create_dir_all(&npm_bin).unwrap();
        fs::create_dir_all(&other_bin).unwrap();
        fs::create_dir_all(&third_bin).unwrap();

        let target_link = usr_bin.join("alibai");
        std::os::unix::fs::symlink(&sidecar, &target_link).unwrap();

        let npm_link = npm_bin.join("alibai");
        std::os::unix::fs::symlink(&npm_cli, &npm_link).unwrap();

        let standalone_bin = create_fake_binary(&other_bin.join("alibai"), "#!/bin/sh\necho custom\n");

        let other_app_link = third_bin.join("alibai");
        std::os::unix::fs::symlink(&other_app_sidecar, &other_app_link).unwrap();

        let search = vec![
            usr_bin.clone(),
            npm_bin.clone(),
            other_bin.clone(),
            third_bin.clone(),
        ];

        let res = uninstall_cli(&target_link, Some(&sidecar), &search, &[], true);
        assert_eq!(res.removed.len(), 1);
        assert_eq!(res.removed[0].path, target_link.display().to_string());
        assert!(res.failed.is_empty());
        assert!(!res.already_absent);
        assert!(fs::symlink_metadata(&target_link).is_err(), "app symlink must be removed");
        assert!(sidecar.exists(), "bundled sidecar must never be removed");

        // All three non-app-owned CLIs must be preserved AND reported with exact paths & reasons.
        assert!(fs::symlink_metadata(&npm_link).is_ok());
        assert!(fs::symlink_metadata(&standalone_bin).is_ok());
        assert!(fs::symlink_metadata(&other_app_link).is_ok());
        assert_eq!(res.skipped.len(), 3);
        assert!(res.skipped.iter().any(|s| {
            s.path == npm_link.display().to_string()
                && s.reason == CliCleanupItemReason::SeparateNpmCli
        }));
        assert!(res.skipped.iter().any(|s| {
            s.path == standalone_bin.display().to_string()
                && s.reason == CliCleanupItemReason::SeparateOtherCli
        }));
        assert!(res.skipped.iter().any(|s| {
            s.path == other_app_link.display().to_string()
                && s.reason == CliCleanupItemReason::OwnershipUncertain
        }));

        // Idempotent when already removed and no other entries on PATH.
        let clean_res = uninstall_cli(&target_link, Some(&sidecar), std::slice::from_ref(&usr_bin), &[], true);
        assert!(clean_res.removed.is_empty());
        assert!(clean_res.skipped.is_empty());
        assert!(clean_res.failed.is_empty());
        assert!(clean_res.already_absent);
        assert_eq!(clean_res.status.status, CliStatusKind::NotInstalled);

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn preserves_unproven_dangling_app_suffix_symlink_and_removes_only_receipt_proven_or_live_owned() {
        use std::os::unix::fs::PermissionsExt;

        let root = make_temp_dir("uninstall-strict-proof");
        let sidecar = create_fake_binary(
            &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let bin_dir = root.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let target_link = bin_dir.join("alibai");

        // 1. Dangling symlink ending in `.app/Contents/MacOS/alibai-sidecar` WITHOUT receipt
        //    MUST be preserved as `ownership_uncertain` (no suffix heuristic!).
        let unrelated_dangling = root.join("Unrelated/Alibai.app/Contents/MacOS/alibai-sidecar");
        std::os::unix::fs::symlink(&unrelated_dangling, &target_link).unwrap();

        let unproven = uninstall_cli_with_receipt(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            None,
            true,
        );
        assert!(unproven.removed.is_empty());
        assert!(unproven.failed.is_empty());
        assert_eq!(unproven.skipped.len(), 1);
        assert_eq!(unproven.skipped[0].path, target_link.display().to_string());
        assert_eq!(unproven.skipped[0].reason, CliCleanupItemReason::OwnershipUncertain);
        assert!(fs::symlink_metadata(&target_link).is_ok(), "unproven dangling symlink must stay");

        // 2. Same dangling symlink WITH an exact recorded install receipt -> provably owned -> removed!
        let receipt = CliInstallReceipt {
            link_path: target_link.display().to_string(),
            target_path: unrelated_dangling.display().to_string(),
        };
        let proven_dangling = uninstall_cli_with_receipt(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            Some(&receipt),
            true,
        );
        assert_eq!(proven_dangling.removed.len(), 1);
        assert!(proven_dangling.failed.is_empty());
        assert!(fs::symlink_metadata(&target_link).is_err());

        // 3. Permission error while probing symlink target (e.g., target parent dir chmod 000)
        //    MUST be reported as permission_denied (NEVER treated as missing/dangling!).
        let locked_dir = root.join("locked-target-dir");
        let locked_target = create_fake_binary(&locked_dir.join("alibai-sidecar"), "#!/bin/sh\necho 0.10.0\n");
        std::os::unix::fs::symlink(&locked_target, &target_link).unwrap();
        fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o000)).unwrap();

        let probe_denied = uninstall_cli_with_receipt(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            None,
            true,
        );
        fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(probe_denied.removed.is_empty());
        assert!(probe_denied.skipped.is_empty());
        assert_eq!(probe_denied.failed.len(), 1);
        assert_eq!(probe_denied.failed[0].code, "permission_denied");
        assert!(fs::symlink_metadata(&target_link).is_ok(), "symlink with unreadable target must not be deleted");
        fs::remove_file(&target_link).unwrap();

        // 4. Live app-owned symlink in read-only parent dir -> permission_denied + retry succeeds!
        std::os::unix::fs::symlink(&sidecar, &target_link).unwrap();
        fs::set_permissions(&bin_dir, fs::Permissions::from_mode(0o555)).unwrap();

        let denied = uninstall_cli(&target_link, Some(&sidecar), std::slice::from_ref(&bin_dir), &[], true);
        assert!(denied.removed.is_empty());
        assert_eq!(denied.failed.len(), 1);
        assert_eq!(denied.failed[0].code, "permission_denied");
        assert!(denied.failed[0].manual_command.as_deref().unwrap().contains("sudo rm -f"));
        assert!(fs::symlink_metadata(&target_link).is_ok());

        fs::set_permissions(&bin_dir, fs::Permissions::from_mode(0o755)).unwrap();
        let retried = uninstall_cli(&target_link, Some(&sidecar), std::slice::from_ref(&bin_dir), &[], true);
        assert_eq!(retried.removed.len(), 1);
        assert!(retried.failed.is_empty());
        assert!(fs::symlink_metadata(&target_link).is_err());
        assert_eq!(retried.status.status, CliStatusKind::NotInstalled);

        // 5. Sidecar missing -> live symlink ownership is uncertain -> preserved safely.
        std::os::unix::fs::symlink(&sidecar, &target_link).unwrap();
        let uncertain = uninstall_cli(&target_link, None, std::slice::from_ref(&bin_dir), &[], true);
        assert!(uncertain.removed.is_empty());
        assert_eq!(uncertain.skipped.len(), 1);
        assert_eq!(uncertain.skipped[0].reason, CliCleanupItemReason::OwnershipUncertain);
        assert!(fs::symlink_metadata(&target_link).is_ok());

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn reports_unreadable_auxiliary_cli_search_paths_with_exact_path_and_reason() {
        use std::os::unix::fs::PermissionsExt;

        let root = make_temp_dir("uninstall-aux-unreadable");
        let sidecar = create_fake_binary(
            &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let primary_bin = root.join("primary-bin");
        let aux_bin = root.join("aux-extra-bin");
        fs::create_dir_all(&primary_bin).unwrap();
        fs::create_dir_all(&aux_bin).unwrap();

        let primary_link = primary_bin.join("alibai");
        std::os::unix::fs::symlink(&sidecar, &primary_link).unwrap();
        let aux_link = aux_bin.join("alibai");
        std::os::unix::fs::symlink(&sidecar, &aux_link).unwrap();

        // Make auxiliary extra dir unreadable (000) -> MUST be reported in failed (NOT silently swallowed)!
        fs::set_permissions(&aux_bin, fs::Permissions::from_mode(0o000)).unwrap();

        let res = uninstall_cli_with_receipt(
            &primary_link,
            Some(&sidecar),
            std::slice::from_ref(&primary_bin),
            std::slice::from_ref(&aux_bin),
            None,
            true,
        );
        fs::set_permissions(&aux_bin, fs::Permissions::from_mode(0o755)).unwrap();

        assert_eq!(res.removed.len(), 1);
        assert_eq!(res.removed[0].path, primary_link.display().to_string());
        assert_eq!(res.failed.len(), 1);
        assert_eq!(res.failed[0].path, aux_link.display().to_string());
        assert_eq!(res.failed[0].code, "permission_denied");
        assert!(res.failed[0].manual_command.as_deref().unwrap().contains("sudo rm -f"));
        assert!(!res.already_absent);
        assert!(fs::symlink_metadata(&aux_link).is_ok(), "unreadable auxiliary link remains until reconfirmed");

        let _ = fs::remove_dir_all(&root);
    }

    fn make_private_tmp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = if Path::new("/private/tmp").exists() {
            PathBuf::from("/private/tmp")
        } else {
            std::env::temp_dir()
        };
        let dir = base.join(format!(
            "alibai-cli-elevated-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn builds_strictly_scoped_elevated_shell_commands_and_rejects_unsafe_paths() {
        let root = make_private_tmp_dir("elevated-cmd");
        let sidecar = create_fake_binary(
            &root.join("App With 'Quotes' & $(whoami).app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let link = root.join("bin dir/alibai");

        // Production policy (allow_override_for_qa = false) strictly restricts elevation to /usr/local/bin/alibai.
        assert!(
            validate_elevated_link_path_with_policy(&link, false).is_err(),
            "production policy must refuse elevated install outside /usr/local/bin/alibai"
        );
        assert!(
            validate_elevated_link_path_with_policy(Path::new("/usr/local/bin/../bin/alibai"), false)
                .is_err(),
            "must reject '..' path components even when resolving to default path"
        );
        assert!(
            validate_elevated_link_path_with_policy(Path::new("/usr/local/./bin/alibai"), false)
                .is_err(),
            "must reject '.' path components"
        );
        assert_eq!(
            validate_elevated_link_path_with_policy(Path::new(DEFAULT_CLI_LINK_PATH), false)
                .unwrap(),
            PathBuf::from(DEFAULT_CLI_LINK_PATH)
        );

        // QA policy permits isolated /private/tmp/<subdir>/alibai and normalizes /tmp/... -> /private/tmp/...
        let fresh = build_elevated_install_shell_command_with_policy(
            &link,
            &sidecar,
            &ElevatedTargetExpectation::Absent,
            "1-2",
            true,
        )
        .unwrap();
        assert!(fresh.contains("/bin/mkdir -p '"));
        assert!(fresh.contains("/bin/ln -s '"));
        assert!(fresh.contains("'\\''Quotes'\\''"));
        assert!(fresh.contains("$(whoami)")); // safely inside single quotes!
        assert!(fresh.contains("if [ -L "));
        assert!(fresh.contains("if [ -e "));

        let atomic = build_elevated_install_shell_command_with_policy(
            &link,
            &sidecar,
            &ElevatedTargetExpectation::Symlink {
                raw_target: PathBuf::from("/old/Alibai.app/Contents/MacOS/alibai-sidecar"),
            },
            "42-99",
            true,
        )
        .unwrap();
        assert!(atomic.contains("/usr/bin/readlink"));
        assert!(atomic.contains(".alibai-link-tmp-42-99"));
        assert!(atomic.contains("/bin/mv -f '"));
        assert!(atomic.contains("|| { /bin/rm -f '"));

        // Reject relative paths, .. traversal, top-level /private/tmp/alibai, outside /private/tmp,
        // unexpected filenames, root parent, control chars, bad suffix, symlinked parent, and existing dir.
        assert!(build_elevated_install_shell_command_with_policy(
            Path::new("usr/local/bin/alibai"),
            &sidecar,
            &ElevatedTargetExpectation::Absent,
            "1",
            true
        )
        .is_err());
        assert!(build_elevated_install_shell_command_with_policy(
            Path::new("/private/tmp/sub/../alibai"),
            &sidecar,
            &ElevatedTargetExpectation::Absent,
            "1",
            true
        )
        .is_err());
        assert!(build_elevated_install_shell_command_with_policy(
            Path::new("/private/tmp/alibai"),
            &sidecar,
            &ElevatedTargetExpectation::Absent,
            "1",
            true
        )
        .is_err());
        assert!(build_elevated_install_shell_command_with_policy(
            Path::new("/var/tmp/sub/alibai"),
            &sidecar,
            &ElevatedTargetExpectation::Absent,
            "1",
            true
        )
        .is_err());
        assert!(build_elevated_install_shell_command_with_policy(
            &root.join("bin/other"),
            &sidecar,
            &ElevatedTargetExpectation::Absent,
            "1",
            true
        )
        .is_err());
        assert!(build_elevated_install_shell_command_with_policy(
            Path::new("/alibai"),
            &sidecar,
            &ElevatedTargetExpectation::Absent,
            "1",
            true
        )
        .is_err());
        assert!(build_elevated_install_shell_command_with_policy(
            Path::new("/private/tmp/bad\nline/alibai"),
            &sidecar,
            &ElevatedTargetExpectation::Absent,
            "1",
            true
        )
        .is_err());
        assert!(build_elevated_install_shell_command_with_policy(
            &link,
            &sidecar,
            &ElevatedTargetExpectation::Symlink {
                raw_target: PathBuf::from("/old/a"),
            },
            "bad;rm",
            true
        )
        .is_err());

        // Reject symlinked parent directory in pre-flight check!
        #[cfg(unix)]
        {
            let real_dir = root.join("real-parent");
            let sym_dir = root.join("sym-parent");
            fs::create_dir_all(&real_dir).unwrap();
            std::os::unix::fs::symlink(&real_dir, &sym_dir).unwrap();
            assert!(validate_elevated_link_path_with_policy(&sym_dir.join("alibai"), true).is_err());
        }

        // Reject if target link path is an existing directory.
        let dir_link = root.join("dir-target/alibai");
        fs::create_dir_all(&dir_link).unwrap();
        assert!(validate_elevated_link_path_with_policy(&dir_link, true).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn elevated_shell_script_blocks_toctou_target_and_parent_changes_at_execution_time() {
        let root = make_private_tmp_dir("elevated-toctou");
        let sidecar = create_fake_binary(
            &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let canonical_sidecar = fs::canonicalize(&sidecar).unwrap();

        let run_sh = |cmd: &str| {
            Command::new("/bin/sh")
                .arg("-c")
                .arg(cmd)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .output()
                .unwrap()
        };

        // Case 1: Absent expectation -> another file appears during auth wait -> MUST refuse (exit 75) & preserve file!
        let dir1 = root.join("case-absent");
        fs::create_dir_all(&dir1).unwrap();
        let link1 = dir1.join("alibai");
        let cmd1 = build_elevated_install_shell_command_with_policy(
            &link1,
            &canonical_sidecar,
            &ElevatedTargetExpectation::Absent,
            "1-1",
            true,
        )
        .unwrap();
        fs::write(&link1, "appeared-during-auth").unwrap();
        let out1 = run_sh(&cmd1);
        assert_eq!(out1.status.code(), Some(75));
        assert_eq!(fs::read_to_string(&link1).unwrap(), "appeared-during-auth");

        // Case 2: Symlink expectation -> symlink repointed during auth wait -> MUST refuse (exit 75) & preserve new target!
        let dir2 = root.join("case-symlink");
        fs::create_dir_all(&dir2).unwrap();
        let link2 = dir2.join("alibai");
        let orig_target = root.join("old/Alibai.app/Contents/MacOS/alibai-sidecar");
        let swapped_target = root.join("other-cli/alibai");
        std::os::unix::fs::symlink(&orig_target, &link2).unwrap();
        let exp2 = capture_elevated_target_expectation(&link2, true).unwrap();
        let cmd2 = build_elevated_install_shell_command_with_policy(
            &link2,
            &canonical_sidecar,
            &exp2,
            "2-1",
            true,
        )
        .unwrap();
        fs::remove_file(&link2).unwrap();
        std::os::unix::fs::symlink(&swapped_target, &link2).unwrap();
        let out2 = run_sh(&cmd2);
        assert_eq!(out2.status.code(), Some(75));
        assert_eq!(fs::read_link(&link2).unwrap(), swapped_target);

        // Case 3: RegularFile expectation -> file replaced with new inode during auth wait -> MUST refuse (exit 75)!
        let dir3 = root.join("case-regfile");
        fs::create_dir_all(&dir3).unwrap();
        let link3 = create_fake_binary(&dir3.join("alibai"), "#!/bin/sh\necho v1\n");
        let exp3 = capture_elevated_target_expectation(&link3, true).unwrap();
        let cmd3 = build_elevated_install_shell_command_with_policy(
            &link3,
            &canonical_sidecar,
            &exp3,
            "3-1",
            true,
        )
        .unwrap();
        fs::remove_file(&link3).unwrap();
        create_fake_binary(&link3, "#!/bin/sh\necho v2-replaced\n");
        let out3 = run_sh(&cmd3);
        assert_eq!(out3.status.code(), Some(75));
        assert!(fs::read_to_string(&link3).unwrap().contains("v2-replaced"));

        // Case 4: Parent swapped to a symlink during auth wait -> MUST refuse (exit 73) & touch nothing!
        let dir4 = root.join("case-parent-swap");
        let decoy = root.join("decoy-target");
        fs::create_dir_all(&dir4).unwrap();
        fs::create_dir_all(&decoy).unwrap();
        let link4 = dir4.join("alibai");
        let cmd4 = build_elevated_install_shell_command_with_policy(
            &link4,
            &canonical_sidecar,
            &ElevatedTargetExpectation::Absent,
            "4-1",
            true,
        )
        .unwrap();
        fs::remove_dir(&dir4).unwrap();
        std::os::unix::fs::symlink(&decoy, &dir4).unwrap();
        let out4 = run_sh(&cmd4);
        assert_eq!(out4.status.code(), Some(73));
        assert!(fs::symlink_metadata(decoy.join("alibai")).is_err());

        // Case 5: Unchanged broken symlink -> atomic replacement succeeds cleanly!
        let dir5 = root.join("case-happy-swap");
        fs::create_dir_all(&dir5).unwrap();
        let link5 = dir5.join("alibai");
        std::os::unix::fs::symlink(&orig_target, &link5).unwrap();
        let exp5 = capture_elevated_target_expectation(&link5, true).unwrap();
        let cmd5 = build_elevated_install_shell_command_with_policy(
            &link5,
            &canonical_sidecar,
            &exp5,
            "5-1",
            true,
        )
        .unwrap();
        let out5 = run_sh(&cmd5);
        assert!(out5.status.success(), "stderr: {}", String::from_utf8_lossy(&out5.stderr));
        assert_eq!(fs::canonicalize(&link5).unwrap(), canonical_sidecar);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn classifies_macos_osascript_cancel_and_failure_outputs_across_locales() {
        assert_eq!(
            classify_osascript_output(true, Some(0), ""),
            ElevatedExecResult::Succeeded
        );
        assert_eq!(
            classify_osascript_output(false, Some(1), "36:98: execution error: User canceled. (-128)\n"),
            ElevatedExecResult::Canceled
        );
        assert_eq!(
            classify_osascript_output(false, Some(1), "36:98: execution error: 사용자가 취소했습니다. (-128)\n"),
            ElevatedExecResult::Canceled
        );
        assert_eq!(
            classify_osascript_output(false, Some(1), "36:98: execution error: ユーザによってキャンセルされました。 (-128)\n"),
            ElevatedExecResult::Canceled
        );
        assert_eq!(
            classify_osascript_output(false, Some(1), "execution error: ln: /usr/local/bin/alibai: Read-only file system (1)"),
            ElevatedExecResult::Failed("execution error: ln: /usr/local/bin/alibai: Read-only file system (1)".to_owned())
        );
        assert_eq!(
            classify_osascript_output(false, Some(1), ""),
            ElevatedExecResult::Failed("Administrator authorization failed (exit code 1).".to_owned())
        );
    }

    #[test]
    fn detects_admin_group_membership_accurately() {
        assert!(parse_admin_groups("staff everyone localaccounts admin _developer"));
        assert!(!parse_admin_groups("staff everyone localaccounts _lpadmin"));
        assert!(!parse_admin_groups(""));
    }

    #[cfg(unix)]
    #[test]
    fn elevated_install_handles_cancel_real_failure_disk_reverification_and_policies() {
        use std::os::unix::fs::PermissionsExt;

        let root = make_private_tmp_dir("elevated-flow");
        let sidecar = create_fake_binary(
            &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        let bin_dir = root.join("priv-bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let target_link = bin_dir.join("alibai");
        fs::set_permissions(&bin_dir, fs::Permissions::from_mode(0o555)).unwrap();

        // 0. Status proactively reports requires_admin=true when parent dir is read-only.
        let status = inspect_cli_status_with_context(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            Some(&home),
            true,
            true,
        );
        assert_eq!(status.status, CliStatusKind::NotInstalled);
        assert!(status.requires_admin);
        assert!(status.is_admin_user);
        assert!(!status.user_scope_available);
        assert_eq!(status.user_scope_link_path, None);

        // 0b. Production policy (allow_override_for_qa = false) refuses elevation for non-default link path!
        let mut invoked_in_prod = false;
        let prod_blocked = install_cli_with_runner_and_policy(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            Some(&home),
            true,
            CliInstallOptions {
                elevate: true,
                ..Default::default()
            },
            false,
            |_cmd| {
                invoked_in_prod = true;
                ElevatedExecResult::Succeeded
            },
        );
        assert!(!invoked_in_prod);
        assert_eq!(prod_blocked.outcome, CliActionOutcomeKind::Failed);
        assert!(prod_blocked
            .message
            .as_deref()
            .unwrap()
            .contains(DEFAULT_CLI_LINK_PATH));

        // 1. User cancels macOS auth dialog -> AuthCanceled (not Failed!), link untouched.
        let canceled = install_cli_with_runner_and_policy(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            Some(&home),
            true,
            CliInstallOptions {
                elevate: true,
                ..Default::default()
            },
            true,
            |_cmd| ElevatedExecResult::Canceled,
        );
        assert_eq!(canceled.outcome, CliActionOutcomeKind::AuthCanceled);
        assert_eq!(canceled.status.status, CliStatusKind::NotInstalled);
        assert!(fs::symlink_metadata(&target_link).is_err());

        // 2. Real elevation error -> Failed with exact reason.
        let failed = install_cli_with_runner_and_policy(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            Some(&home),
            true,
            CliInstallOptions {
                elevate: true,
                ..Default::default()
            },
            true,
            |_cmd| ElevatedExecResult::Failed("Read-only volume".to_owned()),
        );
        assert_eq!(failed.outcome, CliActionOutcomeKind::Failed);
        assert_eq!(failed.message.as_deref(), Some("Read-only volume"));

        // 3. Elevated runner reports Succeeded without actually creating symlink -> disk re-verification catches it!
        let unverified = install_cli_with_runner_and_policy(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            Some(&home),
            true,
            CliInstallOptions {
                elevate: true,
                ..Default::default()
            },
            true,
            |_cmd| ElevatedExecResult::Succeeded,
        );
        assert_eq!(unverified.outcome, CliActionOutcomeKind::Failed);
        assert!(unverified
            .message
            .as_deref()
            .unwrap()
            .contains("could not be verified on disk"));

        // 4. Non-admin account NEVER invokes elevated runner!
        let mut invoked_for_non_admin = false;
        let non_admin = install_cli_with_runner_and_policy(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            Some(&home),
            false,
            CliInstallOptions {
                elevate: true,
                ..Default::default()
            },
            true,
            |_cmd| {
                invoked_for_non_admin = true;
                ElevatedExecResult::Succeeded
            },
        );
        assert!(!invoked_for_non_admin);
        assert_eq!(non_admin.outcome, CliActionOutcomeKind::PermissionDenied);
        assert!(!non_admin.status.is_admin_user);

        // 5. Successful elevated runner executes the generated shell command -> disk re-verification succeeds!
        let canonical_sidecar = fs::canonicalize(&sidecar).unwrap();
        let succeeded = install_cli_with_runner_and_policy(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            Some(&home),
            true,
            CliInstallOptions {
                elevate: true,
                ..Default::default()
            },
            true,
            |cmd| {
                assert!(cmd.contains("/usr/bin/perl"));
                assert!(cmd.contains("flock("));
                assert!(cmd.contains("symlink("));
                fs::set_permissions(&bin_dir, fs::Permissions::from_mode(0o755)).unwrap();
                let out = Command::new("/bin/sh").arg("-c").arg(cmd).output().unwrap();
                fs::set_permissions(&bin_dir, fs::Permissions::from_mode(0o555)).unwrap();
                assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
                ElevatedExecResult::Succeeded
            },
        );
        assert_eq!(succeeded.outcome, CliActionOutcomeKind::Installed);
        assert_eq!(succeeded.status.status, CliStatusKind::InstalledBundled);
        assert_eq!(fs::canonicalize(&target_link).unwrap(), canonical_sidecar);

        // 6. Existing higher-precedence npm CLI on PATH -> elevated switch still enforces PathConflict!
        let higher_bin = root.join("homebrew-bin");
        let npm_cli = create_fake_binary(
            &root.join("node_modules/alibai/dist/cli.js"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        fs::create_dir_all(&higher_bin).unwrap();
        std::os::unix::fs::symlink(&npm_cli, higher_bin.join("alibai")).unwrap();
        let mut invoked_on_conflict = false;
        let conflict = install_cli_with_runner_and_policy(
            &target_link,
            Some(&sidecar),
            &[higher_bin.clone(), bin_dir.clone()],
            &[],
            Some(&home),
            true,
            CliInstallOptions {
                replace_existing: true,
                elevate: true,
                ..Default::default()
            },
            true,
            |_cmd| {
                invoked_on_conflict = true;
                ElevatedExecResult::Succeeded
            },
        );
        assert!(!invoked_on_conflict);
        assert_eq!(conflict.outcome, CliActionOutcomeKind::PathConflict);

        let _ = fs::set_permissions(&bin_dir, fs::Permissions::from_mode(0o755));
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn gates_user_scope_install_strictly_on_confirmed_path_membership() {
        use std::os::unix::fs::PermissionsExt;

        let root = make_temp_dir("user-scope");
        let sidecar = create_fake_binary(
            &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let home = root.join("home");
        let user_bin = home.join(".local/bin");
        fs::create_dir_all(&home).unwrap();
        let priv_bin = root.join("priv-bin");
        fs::create_dir_all(&priv_bin).unwrap();
        fs::set_permissions(&priv_bin, fs::Permissions::from_mode(0o555)).unwrap();
        let target_link = priv_bin.join("alibai");

        // Case 1: ~/.local/bin is NOT in PATH (even if in extra_dirs) -> MUST NOT offer or allow user-scope install!
        let not_on_path = inspect_cli_status_with_context(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&priv_bin),
            std::slice::from_ref(&user_bin),
            Some(&home),
            false,
            true,
        );
        assert!(!not_on_path.user_scope_available);
        assert_eq!(not_on_path.user_scope_link_path, None);

        let refused = install_cli_with_runner(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&priv_bin),
            std::slice::from_ref(&user_bin),
            Some(&home),
            false,
            CliInstallOptions {
                user_scope: true,
                ..Default::default()
            },
            |_cmd| ElevatedExecResult::Failed("must not run".to_owned()),
        );
        assert_eq!(refused.outcome, CliActionOutcomeKind::Failed);
        assert!(fs::symlink_metadata(user_bin.join("alibai")).is_err());

        // Case 2: ~/.local/bin IS on PATH -> offered AND installs cleanly without admin privileges!
        let on_path = inspect_cli_status_with_context(
            &target_link,
            Some(&sidecar),
            &[user_bin.clone(), priv_bin.clone()],
            &[],
            Some(&home),
            false,
            true,
        );
        assert!(on_path.user_scope_available);
        assert_eq!(
            on_path.user_scope_link_path.as_deref(),
            Some(user_bin.join("alibai").to_string_lossy().as_ref())
        );

        let installed = install_cli_with_runner(
            &target_link,
            Some(&sidecar),
            &[user_bin.clone(), priv_bin.clone()],
            &[],
            Some(&home),
            false,
            CliInstallOptions {
                user_scope: true,
                ..Default::default()
            },
            |_cmd| ElevatedExecResult::Failed("must not run".to_owned()),
        );
        assert_eq!(installed.outcome, CliActionOutcomeKind::Installed);
        assert_eq!(installed.status.status, CliStatusKind::InstalledBundled);
        assert_eq!(
            fs::canonicalize(user_bin.join("alibai")).unwrap(),
            fs::canonicalize(&sidecar).unwrap()
        );

        let _ = fs::set_permissions(&priv_bin, fs::Permissions::from_mode(0o755));
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn standalone_cli_supports_reinstall_broken_repair_fallback_and_cleanup_preserving_third_party() {
        let root = make_temp_dir("standalone-lifecycle");
        let sidecar = create_fake_binary(
            &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "#!/bin/sh\necho 0.10.0\n",
        );
        let home = root.join("home");
        let managed_root = managed_cli_root_dir_from(None, Some(&home), None).unwrap();
        let standalone_bin = create_fake_binary(
            &managed_root.join("versions/0.11.0/bin/alibai"),
            "#!/bin/sh\necho 0.11.0\n",
        );
        let managed_current = managed_cli_current_link(&managed_root);
        std::os::unix::fs::symlink(&standalone_bin, &managed_current).unwrap();

        let bin_dir = root.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let target_link = bin_dir.join("alibai");
        std::os::unix::fs::symlink(&managed_current, &target_link).unwrap();

        // 1. Inspect recognizes InstalledStandalone with exact version & source
        let st = inspect_cli_status_with_managed_root(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            Some(&home),
            Some(&managed_root),
            None,
            true,
            true,
        );
        assert_eq!(st.status, CliStatusKind::InstalledStandalone);
        assert_eq!(st.cli_source, Some(CliSourceKind::Standalone));
        assert_eq!(st.active_version.as_deref(), Some("0.11.0"));
        assert_eq!(st.bundled_version.as_deref(), Some("0.10.0"));

        // 2. Reinstall resets cleanly to bundled sidecar (safe fallback)
        let reinstalled = install_cli_with_runner(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            Some(&home),
            true,
            CliInstallOptions {
                replace_existing: true,
                ..Default::default()
            },
            |_| ElevatedExecResult::Failed("should not elevate".to_owned()),
        );
        assert_eq!(reinstalled.outcome, CliActionOutcomeKind::Installed);
        assert_eq!(reinstalled.status.status, CliStatusKind::InstalledBundled);
        assert_eq!(
            fs::canonicalize(&target_link).unwrap(),
            fs::canonicalize(&sidecar).unwrap()
        );

        // 3. Broken standalone symlink falls back cleanly to bundled sidecar on repair
        replace_symlink_atomic(&managed_current, &target_link).unwrap();
        fs::remove_dir_all(managed_root.join("versions")).unwrap();
        let broken = inspect_cli_status_with_managed_root(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            Some(&home),
            Some(&managed_root),
            None,
            true,
            true,
        );
        assert_eq!(broken.status, CliStatusKind::BrokenSymlink);

        let repaired = install_cli_with_runner(
            &target_link,
            Some(&sidecar),
            std::slice::from_ref(&bin_dir),
            &[],
            Some(&home),
            true,
            CliInstallOptions {
                repair_only: true,
                ..Default::default()
            },
            |_| ElevatedExecResult::Failed("should not elevate".to_owned()),
        );
        assert_eq!(repaired.outcome, CliActionOutcomeKind::Repaired);
        assert_eq!(repaired.status.status, CliStatusKind::InstalledBundled);

        // 4. Cleanup removes leftover managed_root + app symlink while preserving third-party npm CLI
        let other_bin = root.join("npm-bin");
        fs::create_dir_all(&other_bin).unwrap();
        let npm_cli = create_fake_binary(
            &root.join("node_modules/alibai/dist/cli.js"),
            "#!/bin/sh\necho 0.9.5\n",
        );
        let npm_link = other_bin.join("alibai");
        std::os::unix::fs::symlink(&npm_cli, &npm_link).unwrap();

        let cleaned = uninstall_cli_with_managed_root(
            &target_link,
            Some(&sidecar),
            &[bin_dir.clone(), other_bin.clone()],
            &[],
            Some(&managed_root),
            None,
            true,
        );
        assert!(cleaned.failed.is_empty());
        assert!(fs::symlink_metadata(&target_link).is_err());
        assert!(
            !has_removable_managed_cli_entries(&managed_root),
            "all standalone CLI artifacts must be removed"
        );
        assert!(
            managed_cli_lock_path(&managed_root).is_file(),
            "stable scope lock file must be preserved across uninstall"
        );
        assert!(fs::symlink_metadata(&npm_link).is_ok(), "npm CLI must stay untouched");
        assert_eq!(cleaned.skipped.len(), 1);
        assert_eq!(cleaned.skipped[0].reason, CliCleanupItemReason::SeparateNpmCli);
        assert!(sidecar.exists(), "bundled sidecar must stay untouched");

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn global_scope_classification_root_ownership_validation_and_elevated_uninstall_slot_guard() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        // 1. `/usr/local/bin/alibai` ALWAYS classifies as Global scope (never user-writable!)
        let home = PathBuf::from("/Users/example-user");
        assert_eq!(
            classify_cli_link_scope(Path::new(DEFAULT_CLI_LINK_PATH), Some(&home), None),
            CliInstallScope::Global
        );
        assert_eq!(
            classify_cli_link_scope(&home.join(".local/bin/alibai"), Some(&home), None),
            CliInstallScope::User
        );

        // 2. Production global managed root policy strictly restricts to DEFAULT_GLOBAL_MANAGED_CLI_DIR
        assert!(validate_global_managed_root_path_with_policy(
            Path::new(DEFAULT_GLOBAL_MANAGED_CLI_DIR),
            false
        )
        .is_ok());
        assert!(validate_global_managed_root_path_with_policy(
            &home.join("Library/Application Support/dev.alibai.desktop/cli"),
            false
        )
        .is_err());
        assert!(validate_global_managed_root_path_with_policy(
            &home.join("Library/Application Support/dev.alibai.desktop/cli"),
            true
        )
        .is_err());

        // 3. validate_global_managed_cli rejects group/world-writable binary or dir
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = if cfg!(target_os = "macos") {
            PathBuf::from("/private/tmp")
        } else {
            std::env::temp_dir()
        };
        let sandbox = base.join(format!(
            "alibai-cli-inst-global-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&sandbox).unwrap();
        fs::set_permissions(&sandbox, fs::Permissions::from_mode(0o755)).unwrap();
        let uid = fs::metadata(&sandbox).unwrap().uid();
        let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());

        let global_root = sandbox.join("global-cli");
        let bin_path = create_fake_binary(
            &global_root.join("versions/0.11.0/bin/alibai"),
            "#!/bin/sh\necho 0.11.0\n",
        );
        for d in [
            global_root.clone(),
            global_root.join("versions"),
            global_root.join("versions/0.11.0"),
            global_root.join("versions/0.11.0/bin"),
        ] {
            fs::set_permissions(&d, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let cur = managed_cli_current_link(&global_root);
        std::os::unix::fs::symlink(&bin_path, &cur).unwrap();

        assert!(validate_global_managed_cli(Some(&global_root), &policy, true).is_some());

        // Make binary group-writable -> MUST be rejected!
        fs::set_permissions(&bin_path, fs::Permissions::from_mode(0o775)).unwrap();
        assert!(validate_global_managed_cli(Some(&global_root), &policy, true).is_none());
        fs::set_permissions(&bin_path, fs::Permissions::from_mode(0o755)).unwrap();

        // Make versions dir world-writable -> MUST be rejected!
        fs::set_permissions(
            global_root.join("versions"),
            fs::Permissions::from_mode(0o757),
        )
        .unwrap();
        assert!(validate_global_managed_cli(Some(&global_root), &policy, true).is_none());
        fs::set_permissions(
            global_root.join("versions"),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();

        // 4. Elevated uninstall script refuses to delete if link was swapped to third-party mid-auth!
        let g_bin = sandbox.join("global-bin");
        fs::create_dir_all(&g_bin).unwrap();
        let g_link = g_bin.join("alibai");
        let third_party = create_fake_binary(&sandbox.join("third-party/alibai"), "#!/bin/sh\necho 9.9.9\n");
        std::os::unix::fs::symlink(&cur, &g_link).unwrap();
        let cmd = build_elevated_uninstall_shell_command_with_policy_and_lock(
            &[(g_link.clone(), cur.clone())],
            std::slice::from_ref(&g_link),
            Some(&global_root),
            true,
            &policy,
            true,
        )
        .unwrap();
        // Swap g_link to third_party right before executing elevated uninstall!
        replace_symlink_atomic(&third_party, &g_link).unwrap();
        let out = Command::new("/bin/sh").arg("-c").arg(&cmd).output().unwrap();
        assert!(!out.status.success(), "elevated uninstall must refuse swapped third-party link");
        assert_eq!(
            fs::canonicalize(&g_link).unwrap(),
            fs::canonicalize(&third_party).unwrap(),
            "third-party link must be preserved intact"
        );

        let _ = fs::remove_dir_all(&sandbox);
    }
}
