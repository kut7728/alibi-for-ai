use crate::sidecar::resolve_sidecar_path;
use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

pub const DEFAULT_CLI_LINK_PATH: &str = "/usr/local/bin/alibai";
const EXTRA_SEARCH_DIRS: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin"];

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

pub fn shell_quote(path: &Path) -> String {
    let raw = path.display().to_string();
    let escaped = raw.replace('\'', "'\\''");
    format!("'{escaped}'")
}

pub fn format_manual_install_command(link_path: &Path, target: &Path) -> String {
    let parent = link_path.parent().unwrap_or_else(|| Path::new("/usr/local/bin"));
    format!(
        "sudo mkdir -p {} && sudo ln -s {} {}",
        shell_quote(parent),
        shell_quote(target),
        shell_quote(link_path),
    )
}

fn collect_search_dirs(path_dirs: &[PathBuf], include_standard_dirs: bool) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();

    for dir in path_dirs {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if seen.insert(dir.clone()) {
            dirs.push(dir.clone());
        }
    }

    if include_standard_dirs {
        for standard in EXTRA_SEARCH_DIRS {
            let candidate = PathBuf::from(standard);
            if seen.insert(candidate.clone()) {
                dirs.push(candidate);
            }
        }
    }

    dirs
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

fn current_path_dirs() -> Vec<PathBuf> {
    std::env::var_os("PATH")
        .map(|raw| std::env::split_paths(&raw).collect())
        .unwrap_or_default()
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

pub fn install_cli_command_with_dialog<R: Runtime>(app: &AppHandle<R>) {
    let outcome = match resolve_sidecar_path() {
        Ok(sidecar_bin) => {
            let path_dirs = current_path_dirs();
            inspect_and_install(Path::new(DEFAULT_CLI_LINK_PATH), &sidecar_bin, &path_dirs, true)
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
        path.to_path_buf()
    }

    #[cfg(unix)]
    #[test]
    fn installs_fresh_symlink_and_is_idempotent() {
        let root = make_temp_dir("fresh");
        let sidecar = create_fake_binary(&root.join("Alibai.app/Contents/MacOS/alibai-sidecar"), "#!/bin/sh\n");
        let bin_dir = root.join("local-bin");
        let target_link = bin_dir.join("alibai");

        let outcome = inspect_and_install(&target_link, &sidecar, std::slice::from_ref(&bin_dir), false);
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

        // Second invocation reports AlreadyInstalled without error or rewriting.
        let second = inspect_and_install(&target_link, &sidecar, std::slice::from_ref(&bin_dir), false);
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
        let sidecar = create_fake_binary(&root.join("Alibai.app/Contents/MacOS/alibai-sidecar"), "sidecar");
        let bin_dir = root.join("local-bin");
        let target_link = bin_dir.join("alibai");

        // Case 1: Regular binary already exists at target_link.
        create_fake_binary(&target_link, "other-binary");
        let outcome = inspect_and_install(&target_link, &sidecar, std::slice::from_ref(&bin_dir), false);
        assert_eq!(
            outcome,
            InstallOutcome::ExistingCommandFound {
                existing_path: target_link.clone(),
                resolved_target: None,
            }
        );
        assert_eq!(fs::read_to_string(&target_link).unwrap(), "other-binary");

        // Case 2: npm global symlink already exists at target_link.
        fs::remove_file(&target_link).unwrap();
        let npm_cli = create_fake_binary(&root.join("npm/lib/node_modules/alibai/dist/cli.js"), "npm-cli");
        std::os::unix::fs::symlink(&npm_cli, &target_link).unwrap();

        let npm_outcome = inspect_and_install(&target_link, &sidecar, std::slice::from_ref(&bin_dir), false);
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

        // Case 3: Broken symlink at target_link must also NOT be overwritten.
        fs::remove_file(&target_link).unwrap();
        let dangling = root.join("deleted/alibai");
        std::os::unix::fs::symlink(&dangling, &target_link).unwrap();
        let broken_outcome = inspect_and_install(&target_link, &sidecar, std::slice::from_ref(&bin_dir), false);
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
        let sidecar = create_fake_binary(&root.join("Alibai.app/Contents/MacOS/alibai-sidecar"), "sidecar");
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
        let sidecar = create_fake_binary(&root.join("App With Spaces.app/Contents/MacOS/alibai-sidecar"), "sidecar");
        let readonly_bin = root.join("readonly-bin");
        fs::create_dir_all(&readonly_bin).unwrap();
        fs::set_permissions(&readonly_bin, fs::Permissions::from_mode(0o555)).unwrap();
        let target_link = readonly_bin.join("alibai");

        let outcome = inspect_and_install(&target_link, &sidecar, std::slice::from_ref(&readonly_bin), false);

        // Restore write bit before cleanup regardless of assertion outcome.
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
}
