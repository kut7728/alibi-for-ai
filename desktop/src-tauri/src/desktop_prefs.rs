use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const DESKTOP_PREFS_FILE: &str = "desktop.json";

static PREFS_LOCK: Mutex<()> = Mutex::new(());

fn default_auto_check_updates() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPrefs {
    #[serde(default)]
    pub onboarding_completed: bool,
    #[serde(default)]
    pub onboarding_skipped: bool,
    #[serde(default = "default_auto_check_updates")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub last_update_check_at: Option<String>,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            onboarding_completed: false,
            onboarding_skipped: false,
            auto_check_updates: default_auto_check_updates(),
            last_update_check_at: None,
        }
    }
}

impl DesktopPrefs {
    pub fn should_show_onboarding(&self) -> bool {
        !self.onboarding_completed && !self.onboarding_skipped
    }
}

pub fn resolve_config_dir() -> Result<PathBuf, String> {
    let alibai_config_dir = std::env::var("ALIBAI_CONFIG_DIR").ok();
    let xdg_config_home = std::env::var("XDG_CONFIG_HOME").ok();
    let app_data = std::env::var("APPDATA").ok();
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    resolve_config_dir_from(
        alibai_config_dir.as_deref(),
        xdg_config_home.as_deref(),
        app_data.as_deref(),
        home.as_deref(),
        cfg!(windows),
    )
}

pub fn resolve_config_dir_from(
    alibai_config_dir: Option<&str>,
    xdg_config_home: Option<&str>,
    app_data: Option<&str>,
    home: Option<&Path>,
    is_windows: bool,
) -> Result<PathBuf, String> {
    if let Some(raw) = alibai_config_dir {
        if !raw.is_empty() {
            let trimmed = raw.trim();
            let path = Path::new(trimmed);
            if trimmed.is_empty() || !path.is_absolute() {
                return Err(format!(
                    "ALIBAI_CONFIG_DIR must be an absolute path (got \"{raw}\")."
                ));
            }
            return Ok(path.to_path_buf());
        }
    }

    if is_windows {
        let base = app_data
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| home.map(|dir| dir.join("AppData").join("Roaming")))
            .ok_or_else(|| "Could not determine user config directory.".to_owned())?;
        return Ok(base.join("alibai"));
    }

    let base = xdg_config_home
        .map(str::trim)
        .filter(|value| !value.is_empty() && Path::new(value).is_absolute())
        .map(PathBuf::from)
        .or_else(|| home.map(|dir| dir.join(".config")))
        .ok_or_else(|| "Could not determine user config directory.".to_owned())?;

    Ok(base.join("alibai"))
}

pub fn desktop_prefs_path() -> Result<PathBuf, String> {
    Ok(resolve_config_dir()?.join(DESKTOP_PREFS_FILE))
}

pub fn load_desktop_prefs_from(path: &Path) -> DesktopPrefs {
    let Ok(raw) = fs::read_to_string(path) else {
        return DesktopPrefs::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn load_desktop_prefs() -> DesktopPrefs {
    let _guard = PREFS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    desktop_prefs_path()
        .map(|path| load_desktop_prefs_from(&path))
        .unwrap_or_default()
}

pub fn save_desktop_prefs_to(path: &Path, prefs: &DesktopPrefs) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Invalid desktop prefs path: {}", path.display()))?;
    let created_parent = !parent.exists();
    if created_parent {
        fs::create_dir_all(parent).map_err(|err| {
            format!(
                "Failed to create config directory {}: {err}",
                parent.display()
            )
        })?;
        // Only tighten permissions on a newly created directory; never chmod pre-existing parent dirs.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }

    let serialized = serde_json::to_string_pretty(prefs)
        .map_err(|err| format!("Failed to serialize desktop preferences: {err}"))?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(
        ".desktop.json.tmp.{}.{nanos}",
        std::process::id()
    ));

    fs::write(&tmp, format!("{serialized}\n"))
        .map_err(|err| format!("Failed to write temporary desktop prefs: {err}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }

    fs::rename(&tmp, path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to save {}: {err}", path.display())
    })
}

/// Serialized read-modify-write for desktop preferences so concurrent onboarding
/// and updater preference changes never overwrite each other's fields.
pub fn update_desktop_prefs<F>(mutate: F) -> Result<DesktopPrefs, String>
where
    F: FnOnce(&mut DesktopPrefs),
{
    let _guard = PREFS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = desktop_prefs_path()?;
    let mut prefs = load_desktop_prefs_from(&path);
    mutate(&mut prefs);
    save_desktop_prefs_to(&path, &prefs)?;
    Ok(prefs)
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
            "alibai-desktop-prefs-test-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolves_config_dir_precedence_matching_presets_ts() {
        let home = Path::new("/Users/tester");

        assert_eq!(
            resolve_config_dir_from(
                Some("/tmp/custom-config"),
                Some("/tmp/xdg"),
                None,
                Some(home),
                false,
            )
            .unwrap(),
            PathBuf::from("/tmp/custom-config")
        );

        assert!(resolve_config_dir_from(
            Some("relative/path"),
            Some("/tmp/xdg"),
            None,
            Some(home),
            false,
        )
        .is_err());

        assert_eq!(
            resolve_config_dir_from(None, Some("/tmp/xdg"), None, Some(home), false).unwrap(),
            PathBuf::from("/tmp/xdg/alibai")
        );

        assert_eq!(
            resolve_config_dir_from(None, Some("relative-xdg"), None, Some(home), false).unwrap(),
            PathBuf::from("/Users/tester/.config/alibai")
        );

        assert_eq!(
            resolve_config_dir_from(None, None, None, Some(home), false).unwrap(),
            PathBuf::from("/Users/tester/.config/alibai")
        );
    }

    #[test]
    fn persists_desktop_prefs_without_touching_sibling_config_json_or_existing_dir_mode() {
        let root = make_temp_dir("roundtrip");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let presets_path = root.join("config.json");
        let original_presets = r#"{"presets":{"Default":{"targets":[],"web":{"widths":[375,1440]}}}}"#;
        fs::write(&presets_path, original_presets).unwrap();

        let prefs_path = root.join(DESKTOP_PREFS_FILE);
        let initial = load_desktop_prefs_from(&prefs_path);
        assert!(initial.should_show_onboarding());
        assert!(initial.auto_check_updates);

        let updated = DesktopPrefs {
            onboarding_completed: true,
            onboarding_skipped: false,
            auto_check_updates: false,
            last_update_check_at: Some("2026-12-11T00:00:00Z".to_owned()),
        };
        save_desktop_prefs_to(&prefs_path, &updated).unwrap();

        let reloaded = load_desktop_prefs_from(&prefs_path);
        assert_eq!(reloaded, updated);
        assert!(!reloaded.should_show_onboarding());
        assert_eq!(fs::read_to_string(&presets_path).unwrap(), original_presets);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let parent_mode = fs::metadata(&root).unwrap().permissions().mode() & 0o777;
            assert_eq!(parent_mode, 0o755, "must not chmod pre-existing parent dir");
            let file_mode = fs::metadata(&prefs_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(file_mode, 0o600, "desktop.json should be 0600");
        }

        let _ = fs::remove_dir_all(&root);
    }
}
