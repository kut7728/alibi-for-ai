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
pub const CLI_LINK_PATH_ENV: &str = "ALIBAI_CLI_LINK_PATH";
pub const CLI_EXTRA_DIRS_ENV: &str = "ALIBAI_CLI_EXTRA_DIRS";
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

fn cli_install_receipt_path() -> Option<PathBuf> {
    resolve_config_dir()
        .ok()
        .map(|dir| dir.join(CLI_INSTALL_RECEIPT_FILE))
}

fn load_cli_install_receipt() -> Option<CliInstallReceipt> {
    let path = cli_install_receipt_path()?;
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn save_cli_install_receipt(link_path: &Path, target_path: &Path) {
    let Some(path) = cli_install_receipt_path() else {
        return;
    };
    let Some(parent) = path.parent() else {
        return;
    };
    if !parent.exists() && fs::create_dir_all(parent).is_err() {
        return;
    }
    let receipt = CliInstallReceipt {
        link_path: link_path.display().to_string(),
        target_path: target_path.display().to_string(),
    };
    let Ok(serialized) = serde_json::to_string_pretty(&receipt) else {
        return;
    };
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(
        ".cli-install-receipt.tmp.{}.{nanos}",
        std::process::id()
    ));
    if fs::write(&tmp, format!("{serialized}\n")).is_err() {
        return;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    if fs::rename(&tmp, &path).is_err() {
        let _ = fs::remove_file(&tmp);
    }
}

fn clear_cli_install_receipt_if_matches(removed_path: &Path) {
    let Some(path) = cli_install_receipt_path() else {
        return;
    };
    let Some(existing) = load_cli_install_receipt() else {
        return;
    };
    if paths_refer_to_same_slot(removed_path, Path::new(&existing.link_path)) {
        let _ = fs::remove_file(path);
    }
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
    BrokenSymlink,
    ExistingNpm,
    ExistingOther,
    SidecarMissing,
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
    pub existing_path: Option<String>,
    pub existing_version: Option<String>,
    pub existing_kind: Option<ExistingCliKind>,
    pub shadowed_path: Option<String>,
    pub path_conflict: bool,
    pub can_replace_directly: bool,
    pub is_legacy_outdated: bool,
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
    SidecarMissing,
    Failed,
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

fn default_extra_search_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = EXTRA_SEARCH_DIRS.iter().map(PathBuf::from).collect();
    if let Some(home_dir) = home {
        dirs.push(home_dir.join(".local").join("bin"));
    }
    dirs
}

fn configured_extra_search_dirs() -> Vec<PathBuf> {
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

fn collect_search_dirs(path_dirs: &[PathBuf], include_standard_dirs: bool) -> Vec<PathBuf> {
    let extra = if include_standard_dirs {
        configured_extra_search_dirs()
    } else {
        Vec::new()
    };
    collect_search_dirs_with_extra(path_dirs, &extra)
}

fn is_executable_file(path: &Path) -> bool {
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

fn points_to_canonical_target(candidate: &Path, expected_canonical: &Path) -> bool {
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

fn is_broken_app_symlink(candidate: &Path) -> Option<PathBuf> {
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
        Some(raw_target)
    } else {
        None
    }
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

/// Strictly proves whether a symlink at `candidate` is owned by THIS Alibai desktop app.
/// Never assumes ownership from a target path suffix heuristic, and never conflates
/// permission/access errors with `NotFound`/dangling symlinks.
fn probe_cli_symlink_ownership(
    candidate: &Path,
    sidecar_canonical: Option<&Path>,
    receipt: Option<&CliInstallReceipt>,
) -> SymlinkOwnershipProbe {
    let raw_target = match fs::read_link(candidate) {
        Ok(target) => target,
        Err(err) if err.kind() == ErrorKind::NotFound => return SymlinkOwnershipProbe::Disappeared,
        Err(err) => return SymlinkOwnershipProbe::AccessError(err),
    };

    match fs::canonicalize(candidate) {
        Ok(canonical_target) => {
            if sidecar_canonical.is_some_and(|expected| canonical_target == expected) {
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
            if matches_recorded_receipt(candidate, &raw_target, receipt) {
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

fn classify_existing_cli(candidate: &Path, resolved_target: Option<&Path>) -> ExistingCliKind {
    if is_broken_app_symlink(candidate).is_some() {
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

fn probe_cli_version(binary: &Path) -> Option<String> {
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

fn paths_refer_to_same_slot(a: &Path, b: &Path) -> bool {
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
    let (sidecar_canonical, bundled_version) =
        match validate_bundled_sidecar(sidecar_bin, probe_versions) {
            Ok(validated) => validated,
            Err(reason) => {
                return CliStatus {
                    status: CliStatusKind::SidecarMissing,
                    link_path: target_link.display().to_string(),
                    target_path: None,
                    bundled_path: None,
                    bundled_version: None,
                    existing_path: None,
                    existing_version: None,
                    existing_kind: None,
                    shadowed_path: None,
                    path_conflict: false,
                    can_replace_directly: false,
                    is_legacy_outdated: false,
                    manual_install_command: format_manual_install_command(
                        target_link,
                        Path::new("/Applications/Alibai.app/Contents/MacOS/alibai-sidecar"),
                    ),
                    npm_uninstall_command: NPM_UNINSTALL_COMMAND.to_owned(),
                    error: Some(reason),
                };
            }
        };

    // Walk PATH directories first, then standard extra directories, preserving exact
    // executable precedence: the FIRST matching `alibai` entry wins.
    let search_dirs = collect_search_dirs_with_extra(path_dirs, extra_dirs);
    let mut winning_bundled: Option<PathBuf> = None;
    let mut shadowed_non_bundled: Option<PathBuf> = None;

    for dir in &search_dirs {
        let candidate = dir.join("alibai");
        if fs::symlink_metadata(&candidate).is_err() {
            continue;
        }
        if points_to_canonical_target(&candidate, &sidecar_canonical) {
            if winning_bundled.is_none() {
                winning_bundled = Some(candidate);
            }
            continue;
        }

        // If a bundled CLI already won earlier in PATH, record this later non-bundled
        // entry only as informational `shadowed_path` instead of misclassifying primary status.
        if winning_bundled.is_some() {
            if shadowed_non_bundled.is_none() {
                shadowed_non_bundled = Some(candidate);
            }
            continue;
        }

        let resolved_target = describe_existing_target(&candidate);
        let kind = classify_existing_cli(&candidate, resolved_target.as_deref());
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
            existing_path: Some(candidate.display().to_string()),
            existing_version,
            existing_kind: Some(kind),
            shadowed_path: None,
            path_conflict,
            can_replace_directly: same_slot,
            is_legacy_outdated,
            manual_install_command: format_manual_install_command_with_force(
                target_link,
                &sidecar_canonical,
                true,
            ),
            npm_uninstall_command: NPM_UNINSTALL_COMMAND.to_owned(),
            error: None,
        };
    }

    // If a bundled CLI won in PATH, report InstalledBundled immediately (alongside any shadowed path).
    if let Some(existing_ours) = winning_bundled {
        if shadowed_non_bundled.is_none()
            && fs::symlink_metadata(target_link).is_ok()
            && !points_to_canonical_target(target_link, &sidecar_canonical)
        {
            shadowed_non_bundled = Some(target_link.to_path_buf());
        }
        return CliStatus {
            status: CliStatusKind::InstalledBundled,
            link_path: existing_ours.display().to_string(),
            target_path: Some(sidecar_canonical.display().to_string()),
            bundled_path: Some(sidecar_canonical.display().to_string()),
            bundled_version,
            existing_path: None,
            existing_version: None,
            existing_kind: None,
            shadowed_path: shadowed_non_bundled.map(|p| p.display().to_string()),
            path_conflict: false,
            can_replace_directly: true,
            is_legacy_outdated: false,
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
        if points_to_canonical_target(target_link, &sidecar_canonical) {
            return CliStatus {
                status: CliStatusKind::InstalledBundled,
                link_path: target_link.display().to_string(),
                target_path: Some(sidecar_canonical.display().to_string()),
                bundled_path: Some(sidecar_canonical.display().to_string()),
                bundled_version,
                existing_path: None,
                existing_version: None,
                existing_kind: None,
                shadowed_path: None,
                path_conflict: false,
                can_replace_directly: true,
                is_legacy_outdated: false,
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
        let kind = classify_existing_cli(target_link, resolved_target.as_deref());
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
            existing_path: Some(target_link.display().to_string()),
            existing_version,
            existing_kind: Some(kind),
            shadowed_path: None,
            path_conflict: false,
            can_replace_directly: true,
            is_legacy_outdated,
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
        existing_path: None,
        existing_version: None,
        existing_kind: None,
        shadowed_path: None,
        path_conflict: false,
        can_replace_directly: true,
        is_legacy_outdated: false,
        manual_install_command: format_manual_install_command(target_link, &sidecar_canonical),
        npm_uninstall_command: NPM_UNINSTALL_COMMAND.to_owned(),
        error: None,
    }
}

pub fn install_or_switch_cli(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    replace_existing: bool,
    repair_only: bool,
    _probe_versions: bool,
) -> CliActionResult {
    // ALWAYS require a valid executable bundled sidecar + version probe before writing any symlink.
    let initial = inspect_cli_status(target_link, sidecar_bin, path_dirs, extra_dirs, true);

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
        CliStatusKind::InstalledBundled => {
            if !replace_existing && !repair_only {
                return CliActionResult {
                    outcome: CliActionOutcomeKind::AlreadyInstalled,
                    status: initial,
                    manual_command: None,
                    message: None,
                };
            }
            let link_to_update = PathBuf::from(&initial.link_path);
            if let Err(err) = replace_symlink_atomic(&sidecar_canonical, &link_to_update) {
                return handle_link_error(err, &link_to_update, &sidecar_canonical, initial, true);
            }
            let updated = inspect_cli_status(target_link, sidecar_bin, path_dirs, extra_dirs, true);
            CliActionResult {
                outcome: if repair_only {
                    CliActionOutcomeKind::Repaired
                } else {
                    CliActionOutcomeKind::Installed
                },
                status: updated,
                manual_command: None,
                message: None,
            }
        }
        CliStatusKind::BrokenSymlink => {
            let broken_link = PathBuf::from(&initial.link_path);
            if !replace_existing && !repair_only {
                return CliActionResult {
                    outcome: CliActionOutcomeKind::ExistingCommandFound,
                    status: initial,
                    manual_command: None,
                    message: None,
                };
            }
            if let Err(err) = replace_symlink_atomic(&sidecar_canonical, &broken_link) {
                return handle_link_error(err, &broken_link, &sidecar_canonical, initial, true);
            }
            let updated = inspect_cli_status(target_link, sidecar_bin, path_dirs, extra_dirs, true);
            CliActionResult {
                outcome: CliActionOutcomeKind::Repaired,
                status: updated,
                manual_command: None,
                message: None,
            }
        }
        CliStatusKind::ExistingNpm | CliStatusKind::ExistingOther => {
            if !replace_existing {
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
            if let Err(err) = replace_symlink_atomic(&sidecar_canonical, target_link) {
                return handle_link_error(err, target_link, &sidecar_canonical, initial, true);
            }
            let updated = inspect_cli_status(target_link, sidecar_bin, path_dirs, extra_dirs, true);
            CliActionResult {
                outcome: CliActionOutcomeKind::Switched,
                status: updated,
                manual_command: None,
                message: None,
            }
        }
        CliStatusKind::NotInstalled => {
            if let Err(err) = ensure_parent_and_create_symlink(&sidecar_canonical, target_link) {
                return handle_link_error(err, target_link, &sidecar_canonical, initial, false);
            }
            let updated = inspect_cli_status(target_link, sidecar_bin, path_dirs, extra_dirs, true);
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
fn replace_symlink_atomic(target: &Path, link_path: &Path) -> std::io::Result<()> {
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

pub fn install_current_cli(replace_existing: bool, repair_only: bool) -> CliActionResult {
    let target_link = configured_target_link_path();
    let path_dirs = current_path_dirs();
    let extra_dirs = configured_extra_search_dirs();
    let sidecar = resolve_sidecar_path().ok();
    let result = install_or_switch_cli(
        &target_link,
        sidecar.as_deref(),
        &path_dirs,
        &extra_dirs,
        replace_existing,
        repair_only,
        true,
    );
    if matches!(
        result.outcome,
        CliActionOutcomeKind::Installed
            | CliActionOutcomeKind::AlreadyInstalled
            | CliActionOutcomeKind::Repaired
            | CliActionOutcomeKind::Switched
    ) {
        if let Some(target_path) = result.status.target_path.as_deref() {
            save_cli_install_receipt(Path::new(&result.status.link_path), Path::new(target_path));
        }
    }
    result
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

pub fn uninstall_cli_with_receipt(
    target_link: &Path,
    sidecar_bin: Option<&Path>,
    path_dirs: &[PathBuf],
    extra_dirs: &[PathBuf],
    receipt: Option<&CliInstallReceipt>,
    probe_versions: bool,
) -> CliUninstallResult {
    let sidecar_canonical = validate_bundled_sidecar(sidecar_bin, false)
        .ok()
        .map(|(canonical, _)| canonical);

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

    for candidate in candidates {
        let meta = match fs::symlink_metadata(&candidate) {
            Ok(meta) => meta,
            Err(err)
                if err.kind() == ErrorKind::NotFound || err.kind() == ErrorKind::NotADirectory =>
            {
                continue;
            }
            Err(err) if err.kind() == ErrorKind::PermissionDenied => {
                failed.push(CliCleanupFailedItem {
                    path: candidate.display().to_string(),
                    code: "permission_denied".to_owned(),
                    error: format!("Permission denied accessing {}: {err}", candidate.display()),
                    manual_command: Some(format_manual_uninstall_command(&candidate)),
                });
                continue;
            }
            Err(err) => {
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
            match probe_cli_symlink_ownership(&candidate, sidecar_canonical.as_deref(), receipt) {
                SymlinkOwnershipProbe::Disappeared => continue,
                SymlinkOwnershipProbe::AccessError(err) => {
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
                            Some(format_manual_uninstall_command(&candidate))
                        } else {
                            None
                        },
                    });
                    continue;
                }
                SymlinkOwnershipProbe::OwnedLive(proven_target)
                | SymlinkOwnershipProbe::OwnedDanglingReceipt(proven_target) => {
                    // Re-verify immediately before unlinking to defend against concurrent replacement.
                    let still_owned = matches!(
                        fs::symlink_metadata(&candidate),
                        Ok(ref current_meta) if current_meta.file_type().is_symlink()
                    ) && matches!(
                        probe_cli_symlink_ownership(
                            &candidate,
                            sidecar_canonical.as_deref(),
                            receipt
                        ),
                        SymlinkOwnershipProbe::OwnedLive(_)
                            | SymlinkOwnershipProbe::OwnedDanglingReceipt(_)
                    );
                    if !still_owned {
                        skipped.push(CliCleanupSkippedItem {
                            path: candidate.display().to_string(),
                            target: describe_existing_target(&candidate)
                                .map(|p| p.display().to_string()),
                            reason: CliCleanupItemReason::OwnershipUncertain,
                        });
                        continue;
                    }
                    match fs::remove_file(&candidate) {
                        Ok(()) => {
                            removed.push(CliCleanupRemovedItem {
                                path: candidate.display().to_string(),
                                target: Some(proven_target.display().to_string()),
                            });
                        }
                        Err(err) if err.kind() == ErrorKind::NotFound => {
                            // Already removed concurrently; treat as idempotent.
                        }
                        Err(err) if err.kind() == ErrorKind::PermissionDenied => {
                            failed.push(CliCleanupFailedItem {
                                path: candidate.display().to_string(),
                                code: "permission_denied".to_owned(),
                                error: format!(
                                    "Permission denied removing {}: {err}",
                                    candidate.display()
                                ),
                                manual_command: Some(format_manual_uninstall_command(&candidate)),
                            });
                        }
                        Err(err) => {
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
                        match classify_existing_cli(&candidate, target.as_deref()) {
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
        let reason = match classify_existing_cli(&candidate, None) {
            ExistingCliKind::Npm => CliCleanupItemReason::SeparateNpmCli,
            ExistingCliKind::BrokenAppSymlink => CliCleanupItemReason::OwnershipUncertain,
            ExistingCliKind::Other => CliCleanupItemReason::SeparateOtherCli,
        };
        skipped.push(CliCleanupSkippedItem {
            path: candidate.display().to_string(),
            target: None,
            reason,
        });
    }

    let already_absent = removed.is_empty() && skipped.is_empty() && failed.is_empty();
    let status = inspect_cli_status(
        target_link,
        sidecar_bin,
        path_dirs,
        extra_dirs,
        probe_versions,
    );

    CliUninstallResult {
        removed,
        skipped,
        failed,
        already_absent,
        status,
    }
}

pub fn uninstall_current_cli() -> CliUninstallResult {
    let target_link = configured_target_link_path();
    let path_dirs = current_path_dirs();
    let extra_dirs = configured_extra_search_dirs();
    let sidecar = resolve_sidecar_path().ok();
    let receipt = load_cli_install_receipt();
    let result = uninstall_cli_with_receipt(
        &target_link,
        sidecar.as_deref(),
        &path_dirs,
        &extra_dirs,
        receipt.as_ref(),
        true,
    );
    for item in &result.removed {
        clear_cli_install_receipt_if_matches(Path::new(&item.path));
    }
    result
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
    let outcome = match resolve_sidecar_path() {
        Ok(sidecar_bin) => {
            let target_link = configured_target_link_path();
            let path_dirs = current_path_dirs();
            inspect_and_install(&target_link, &sidecar_bin, &path_dirs, true)
        }
        Err(reason) => InstallOutcome::SidecarMissing { reason },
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
}
