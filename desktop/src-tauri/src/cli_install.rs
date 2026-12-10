use crate::sidecar::resolve_sidecar_path;
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

pub const DEFAULT_CLI_LINK_PATH: &str = "/usr/local/bin/alibai";
pub const CLI_LINK_PATH_ENV: &str = "ALIBAI_CLI_LINK_PATH";
pub const CLI_EXTRA_DIRS_ENV: &str = "ALIBAI_CLI_EXTRA_DIRS";
pub const NPM_UNINSTALL_COMMAND: &str = "npm uninstall -g alibai";
const EXTRA_SEARCH_DIRS: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin"];
const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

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
    if fs::canonicalize(candidate).is_ok() {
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
    if !binary.exists() {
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
    let sidecar_canonical = match sidecar_bin {
        Some(path) => match fs::canonicalize(path) {
            Ok(resolved) if resolved.is_file() => Ok(resolved),
            Ok(resolved) => Err(format!(
                "Bundled sidecar is not a file: {}",
                resolved.display()
            )),
            Err(err) => Err(format!(
                "Bundled sidecar not found at {}: {err}",
                path.display()
            )),
        },
        None => Err("Bundled sidecar path could not be resolved.".to_owned()),
    };

    let sidecar_canonical = match sidecar_canonical {
        Ok(path) => path,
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

    let bundled_version = if probe_versions {
        probe_cli_version(&sidecar_canonical)
    } else {
        None
    };

    let search_dirs = collect_search_dirs_with_extra(path_dirs, extra_dirs);
    let mut installed_in_path: Option<PathBuf> = None;

    for dir in &search_dirs {
        let candidate = dir.join("alibai");
        if fs::symlink_metadata(&candidate).is_err() {
            continue;
        }
        if points_to_canonical_target(&candidate, &sidecar_canonical) {
            if installed_in_path.is_none() {
                installed_in_path = Some(candidate);
            }
            continue;
        }

        let resolved_target = describe_existing_target(&candidate);
        let kind = classify_existing_cli(&candidate, resolved_target.as_deref());
        let same_slot = paths_refer_to_same_slot(&candidate, target_link);
        let path_conflict = !same_slot;
        let existing_version = if probe_versions && kind != ExistingCliKind::BrokenAppSymlink {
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
        let existing_version = if probe_versions && kind != ExistingCliKind::BrokenAppSymlink {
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

    if let Some(existing_ours) = installed_in_path {
        return CliStatus {
            status: CliStatusKind::InstalledBundled,
            link_path: existing_ours.display().to_string(),
            target_path: Some(sidecar_canonical.display().to_string()),
            bundled_path: Some(sidecar_canonical.display().to_string()),
            bundled_version,
            existing_path: None,
            existing_version: None,
            existing_kind: None,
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

    CliStatus {
        status: CliStatusKind::NotInstalled,
        link_path: target_link.display().to_string(),
        target_path: None,
        bundled_path: Some(sidecar_canonical.display().to_string()),
        bundled_version,
        existing_path: None,
        existing_version: None,
        existing_kind: None,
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
    probe_versions: bool,
) -> CliActionResult {
    let initial = inspect_cli_status(target_link, sidecar_bin, path_dirs, extra_dirs, probe_versions);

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
            // Reinstall/refresh target_link cleanly if requested.
            let link_to_update = PathBuf::from(&initial.link_path);
            if let Err(err) = replace_symlink(&sidecar_canonical, &link_to_update) {
                return handle_link_error(err, &link_to_update, &sidecar_canonical, initial, true);
            }
            let updated = inspect_cli_status(
                target_link,
                sidecar_bin,
                path_dirs,
                extra_dirs,
                probe_versions,
            );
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
            if let Err(err) = replace_symlink(&sidecar_canonical, &broken_link) {
                return handle_link_error(err, &broken_link, &sidecar_canonical, initial, true);
            }
            let updated = inspect_cli_status(
                target_link,
                sidecar_bin,
                path_dirs,
                extra_dirs,
                probe_versions,
            );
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
            if let Err(err) = replace_symlink(&sidecar_canonical, target_link) {
                return handle_link_error(err, target_link, &sidecar_canonical, initial, true);
            }
            let updated = inspect_cli_status(
                target_link,
                sidecar_bin,
                path_dirs,
                extra_dirs,
                probe_versions,
            );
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
            let updated = inspect_cli_status(
                target_link,
                sidecar_bin,
                path_dirs,
                extra_dirs,
                probe_versions,
            );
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

fn replace_symlink(target: &Path, link_path: &Path) -> std::io::Result<()> {
    if fs::symlink_metadata(link_path).is_ok() {
        fs::remove_file(link_path)?;
    }
    ensure_parent_and_create_symlink(target, link_path)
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
    let sidecar_canonical = match fs::canonicalize(sidecar_bin) {
        Ok(path) if path.is_file() => path,
        Ok(path) => {
            return InstallOutcome::SidecarMissing {
                reason: format!("Bundled sidecar is not a file: {}", path.display()),
            };
        }
        Err(err) => {
            return InstallOutcome::SidecarMissing {
                reason: format!(
                    "Bundled sidecar not found at {}: {err}",
                    sidecar_bin.display()
                ),
            };
        }
    };

    // 1. Check all PATH / standard search directories first so any existing `alibai`
    // (for example an npm global install in /opt/homebrew/bin or ~/.nvm) is never shadowed or overwritten.
    let search_dirs = collect_search_dirs(path_dirs, include_standard_dirs);
    let mut installed_in_path: Option<PathBuf> = None;

    for dir in &search_dirs {
        let candidate = dir.join("alibai");
        if fs::symlink_metadata(&candidate).is_err() {
            continue;
        }
        if points_to_canonical_target(&candidate, &sidecar_canonical) {
            if installed_in_path.is_none() {
                installed_in_path = Some(candidate);
            }
            continue;
        }
        return InstallOutcome::ExistingCommandFound {
            resolved_target: describe_existing_target(&candidate),
            existing_path: candidate,
        };
    }

    // 2. Inspect target_link directly (covers target_link even if its parent isn't in PATH).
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

    if let Some(existing_ours) = installed_in_path {
        return InstallOutcome::AlreadyInstalled {
            link_path: existing_ours,
        };
    }

    // 3. Ensure parent directory exists and create the symlink cleanly.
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
    install_or_switch_cli(
        &target_link,
        sidecar.as_deref(),
        &path_dirs,
        &extra_dirs,
        replace_existing,
        repair_only,
        true,
    )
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
    use std::time::{SystemTime, UNIX_EPOCH};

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
            "sidecar",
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
            "npm-cli",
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
            "sidecar",
        );
        let homebrew_bin = root.join("homebrew-bin");
        let npm_cli = create_fake_binary(&root.join("node_modules/alibai/dist/cli.js"), "npm");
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
    fn reports_permission_denied_with_manual_command() {
        use std::os::unix::fs::PermissionsExt;

        let root = make_temp_dir("readonly");
        let sidecar = create_fake_binary(
            &root.join("App With Spaces.app/Contents/MacOS/alibai-sidecar"),
            "sidecar",
        );
        let readonly_bin = root.join("readonly-bin");
        fs::create_dir_all(&readonly_bin).unwrap();
        fs::set_permissions(&readonly_bin, fs::Permissions::from_mode(0o555)).unwrap();
        let target_link = readonly_bin.join("alibai");

        let outcome = inspect_and_install(
            &target_link,
            &sidecar,
            std::slice::from_ref(&readonly_bin),
            false,
        );

        let _ = fs::set_permissions(&readonly_bin, fs::Permissions::from_mode(0o755));

        match outcome {
            InstallOutcome::PermissionDenied {
                link_path,
                manual_command,
                ..
            } => {
                assert_eq!(link_path, target_link);
                assert!(manual_command.contains("sudo ln -s '"));
                assert!(manual_command.contains("App With Spaces.app"));
            }
            other => panic!("expected PermissionDenied, got {other:?}"),
        }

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

        // Non-replace install must still refuse without repair/replace confirmation.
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

        // One-click repair replaces the dangling app link cleanly.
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

        // Even with replace_existing=true, must NOT delete /opt/homebrew/bin/alibai or shadow it.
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

        // Case B: Existing npm CLI at target_link itself -> explicit replace_existing=true switches cleanly.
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

        // Without confirmation, npm CLI remains untouched.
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

        // With explicit confirmation, switches cleanly to bundled sidecar.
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
}
