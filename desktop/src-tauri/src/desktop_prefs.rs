use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const DESKTOP_PREFS_FILE: &str = "desktop.json";

pub const RUNS_COL_MIN_WIDTH: u32 = 100;
pub const RUNS_COL_MAX_WIDTH: u32 = 2400;
pub const STALLED_MIN_MINUTES: u32 = 1;
pub const STALLED_MAX_MINUTES: u32 = 120;
pub const DEFAULT_STALLED_MINUTES: u32 = 10;

static PREFS_LOCK: Mutex<()> = Mutex::new(());

fn default_auto_check_updates() -> bool {
    true
}

fn default_true() -> bool {
    true
}

fn default_stalled_minutes() -> u32 {
    DEFAULT_STALLED_MINUTES
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardNotificationPrefs {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub on_decision: bool,
    #[serde(default = "default_true")]
    pub on_completed: bool,
    #[serde(default = "default_true")]
    pub on_failure_or_stalled: bool,
    #[serde(default = "default_stalled_minutes")]
    pub stalled_minutes: u32,
}

impl Default for DashboardNotificationPrefs {
    fn default() -> Self {
        Self {
            enabled: true,
            on_decision: true,
            on_completed: true,
            on_failure_or_stalled: true,
            stalled_minutes: DEFAULT_STALLED_MINUTES,
        }
    }
}

impl DashboardNotificationPrefs {
    pub fn sanitized(mut self) -> Self {
        if !(STALLED_MIN_MINUTES..=STALLED_MAX_MINUTES).contains(&self.stalled_minutes) {
            self.stalled_minutes = DEFAULT_STALLED_MINUTES;
        }
        self
    }
}

pub fn normalize_start_view(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "dashboard" => Some("dashboard"),
        "cases" => Some("cases"),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunsTableColumns {
    pub title: u32,
    pub branch: u32,
}

pub fn normalize_language(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "en" => Some("en"),
        "ko" => Some("ko"),
        "ja" => Some("ja"),
        _ => None,
    }
}

pub fn validate_runs_table_columns(cols: &RunsTableColumns) -> Result<RunsTableColumns, String> {
    if !(RUNS_COL_MIN_WIDTH..=RUNS_COL_MAX_WIDTH).contains(&cols.title)
        || !(RUNS_COL_MIN_WIDTH..=RUNS_COL_MAX_WIDTH).contains(&cols.branch)
    {
        return Err(format!(
            "Runs table column widths must be between {RUNS_COL_MIN_WIDTH} and {RUNS_COL_MAX_WIDTH} px."
        ));
    }
    Ok(cols.clone())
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runs_table_columns: Option<RunsTableColumns>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_start_view: Option<String>,
    #[serde(default)]
    pub dashboard_notifications: DashboardNotificationPrefs,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            onboarding_completed: false,
            onboarding_skipped: false,
            auto_check_updates: default_auto_check_updates(),
            last_update_check_at: None,
            language: None,
            runs_table_columns: None,
            default_start_view: None,
            dashboard_notifications: DashboardNotificationPrefs::default(),
        }
    }
}

impl DesktopPrefs {
    pub fn should_show_onboarding(&self) -> bool {
        !self.onboarding_completed && !self.onboarding_skipped
    }

    pub fn effective_start_view(&self) -> &'static str {
        self.default_start_view
            .as_deref()
            .and_then(normalize_start_view)
            .unwrap_or("dashboard")
    }

    pub fn sanitized(mut self) -> Self {
        self.language = self
            .language
            .as_deref()
            .and_then(normalize_language)
            .map(str::to_owned);
        self.runs_table_columns = self
            .runs_table_columns
            .and_then(|cols| validate_runs_table_columns(&cols).ok());
        self.default_start_view = self
            .default_start_view
            .as_deref()
            .and_then(normalize_start_view)
            .map(str::to_owned);
        self.dashboard_notifications = self.dashboard_notifications.sanitized();
        self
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
    serde_json::from_str::<DesktopPrefs>(&raw)
        .map(DesktopPrefs::sanitized)
        .unwrap_or_default()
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

    rename_with_windows_retry(&tmp, path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to save {}: {err}", path.display())
    })
}

fn rename_with_windows_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        let mut last_err = None;
        for attempt in 0..5u64 {
            match fs::rename(from, to) {
                Ok(()) => return Ok(()),
                Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied && attempt < 4 => {
                    last_err = Some(err);
                    std::thread::sleep(std::time::Duration::from_millis(20 * (attempt + 1)));
                }
                Err(err) => return Err(err),
            }
        }
        Err(last_err.unwrap_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::PermissionDenied, "rename failed")
        }))
    }
    #[cfg(not(windows))]
    {
        fs::rename(from, to)
    }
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
        let (home_str, custom_config, xdg_dir, app_data) = if cfg!(windows) {
            (
                r"C:\Users\tester",
                r"C:\tmp\custom-config",
                r"C:\tmp\xdg",
                r"C:\Users\tester\AppData\Roaming",
            )
        } else {
            (
                "/Users/tester",
                "/tmp/custom-config",
                "/tmp/xdg",
                "/Users/tester/AppData/Roaming",
            )
        };
        let home = Path::new(home_str);

        assert_eq!(
            resolve_config_dir_from(
                Some(custom_config),
                Some(xdg_dir),
                None,
                Some(home),
                false,
            )
            .unwrap(),
            PathBuf::from(custom_config)
        );

        assert!(resolve_config_dir_from(
            Some("relative/path"),
            Some(xdg_dir),
            None,
            Some(home),
            false,
        )
        .is_err());

        assert_eq!(
            resolve_config_dir_from(None, Some(xdg_dir), None, Some(home), false).unwrap(),
            PathBuf::from(xdg_dir).join("alibai")
        );

        assert_eq!(
            resolve_config_dir_from(None, Some("relative-xdg"), None, Some(home), false).unwrap(),
            home.join(".config").join("alibai")
        );

        assert_eq!(
            resolve_config_dir_from(None, None, None, Some(home), false).unwrap(),
            home.join(".config").join("alibai")
        );

        assert_eq!(
            resolve_config_dir_from(None, None, Some(app_data), Some(home), true).unwrap(),
            PathBuf::from(app_data).join("alibai")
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
            language: Some("ko".to_owned()),
            runs_table_columns: Some(RunsTableColumns {
                title: 340,
                branch: 280,
            }),
            default_start_view: Some("cases".to_owned()),
            dashboard_notifications: DashboardNotificationPrefs {
                enabled: true,
                on_decision: true,
                on_completed: false,
                on_failure_or_stalled: true,
                stalled_minutes: 15,
            },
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

    #[test]
    fn loads_legacy_desktop_json_without_new_fields_and_sanitizes_invalid_values() {
        let root = make_temp_dir("legacy-compat");
        let prefs_path = root.join(DESKTOP_PREFS_FILE);

        // Legacy v0.2.0 desktop.json without `language` or `runsTableColumns`
        let legacy = r#"{
  "onboardingCompleted": true,
  "onboardingSkipped": false,
  "autoCheckUpdates": false,
  "lastUpdateCheckAt": "2026-12-10T12:00:00Z"
}"#;
        fs::write(&prefs_path, legacy).unwrap();
        let loaded = load_desktop_prefs_from(&prefs_path);
        assert!(loaded.onboarding_completed);
        assert!(!loaded.auto_check_updates);
        assert_eq!(loaded.language, None);
        assert_eq!(loaded.runs_table_columns, None);
        assert_eq!(loaded.effective_start_view(), "dashboard");
        assert_eq!(loaded.dashboard_notifications, DashboardNotificationPrefs::default());

        // Invalid language / out-of-range column widths are sanitized without discarding other valid prefs
        let invalid_new = r#"{
  "onboardingCompleted": true,
  "onboardingSkipped": false,
  "autoCheckUpdates": true,
  "language": "fr",
  "runsTableColumns": { "title": 10, "branch": 99999 }
}"#;
        fs::write(&prefs_path, invalid_new).unwrap();
        let sanitized = load_desktop_prefs_from(&prefs_path);
        assert!(sanitized.onboarding_completed);
        assert_eq!(sanitized.language, None);
        assert_eq!(sanitized.runs_table_columns, None);

        // Valid normalization + validation helpers
        assert_eq!(normalize_language(" EN "), Some("en"));
        assert_eq!(normalize_language("ko"), Some("ko"));
        assert_eq!(normalize_language("JA"), Some("ja"));
        assert_eq!(normalize_language("de"), None);
        assert!(validate_runs_table_columns(&RunsTableColumns {
            title: 320,
            branch: 240,
        })
        .is_ok());
        assert!(validate_runs_table_columns(&RunsTableColumns {
            title: 50,
            branch: 240,
        })
        .is_err());
        assert!(validate_runs_table_columns(&RunsTableColumns {
            title: 320,
            branch: 5000,
        })
        .is_err());

        let _ = fs::remove_dir_all(&root);
    }
}
