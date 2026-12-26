use crate::require_local_viewer_origin;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use tauri::{AppHandle, WebviewWindow};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenDashboardSourceRequest {
    pub kind: String,
    pub chat_id: Option<String>,
    pub bot_name: Option<String>,
    pub terminal_handle: Option<String>,
    #[allow(dead_code)]
    pub worktree_path: Option<String>,
    pub app: Option<String>,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub cli: Option<String>,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenDashboardSourceResult {
    pub ok: bool,
    pub mode: String,
    pub copied_text: Option<String>,
    pub message: String,
}

pub fn is_safe_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':')
        })
}

pub fn is_safe_bot_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && !value.chars().any(|c| c.is_control() || matches!(c, ';' | '|' | '&' | '$' | '`' | '"' | '\''))
}

pub fn normalize_desktop_app_name(raw: &str) -> Option<&'static str> {
    match raw.trim() {
        "Claude" => Some("Claude"),
        "ChatGPT" | "Codex" => Some("ChatGPT"),
        "Cursor" => Some("Cursor"),
        "Antigravity" => Some("Antigravity"),
        "Orca" => Some("Orca"),
        _ => None,
    }
}

pub fn build_cli_resume_command(cli: &str, session_id: &str) -> Result<String, String> {
    if !is_safe_identifier(session_id) {
        return Err("Invalid CLI session ID.".to_owned());
    }
    match cli.trim() {
        "claude" => Ok(format!("claude --resume {session_id}")),
        "codex" => Ok(format!("codex resume {session_id}")),
        "cursor-agent" => Ok(format!("cursor-agent --resume {session_id}")),
        "agy" => Ok(format!("agy -r {session_id}")),
        _ => Err(format!("Unsupported CLI target '{cli}'.")),
    }
}

pub fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub fn applescript_escape(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

fn copy_to_clipboard(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(mut child) = Command::new("/usr/bin/pbcopy")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            return child.wait().map(|s| s.success()).unwrap_or(false);
        }
        false
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = text;
        false
    }
}

fn resolve_orca_bin() -> String {
    for candidate in [
        "/Applications/Orca.app/Contents/MacOS/orca",
        "/Applications/Orca.app/Contents/Resources/bin/orca",
        "/opt/homebrew/bin/orca",
        "/usr/local/bin/orca",
    ] {
        if Path::new(candidate).is_file() {
            return candidate.to_owned();
        }
    }
    "orca".to_owned()
}

fn open_orca_target(req: &OpenDashboardSourceRequest) -> Result<OpenDashboardSourceResult, String> {
    let orca_bin = resolve_orca_bin();

    if let Some(handle) = req.terminal_handle.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if !is_safe_identifier(handle) {
            return Err("Invalid Orca terminal handle.".to_owned());
        }
        if let Ok(status) = Command::new(&orca_bin)
            .args(["terminal", "switch", "--terminal", handle])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
        {
            if status.success() {
                return Ok(OpenDashboardSourceResult {
                    ok: true,
                    mode: "orca-terminal".to_owned(),
                    copied_text: None,
                    message: "Orca 터미널 세션으로 이동했습니다.".to_owned(),
                });
            }
        }
    }

    if let Some(chat_id) = req.chat_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if !is_safe_identifier(chat_id) {
            return Err("Invalid Orca chat ID.".to_owned());
        }
        let mut cmd = Command::new(&orca_bin);
        cmd.args(["bot", "chats", "open", chat_id]);
        if let Some(bot_name) = req.bot_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if is_safe_bot_name(bot_name) {
                cmd.args(["--bot", bot_name]);
            }
        }
        cmd.arg("--focus");
        if let Ok(status) = cmd.stdout(Stdio::null()).stderr(Stdio::null()).status() {
            if status.success() {
                return Ok(OpenDashboardSourceResult {
                    ok: true,
                    mode: "orca-chat".to_owned(),
                    copied_text: None,
                    message: "Orca 원본 대화로 이동했습니다.".to_owned(),
                });
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("/usr/bin/open")
            .args(["-a", "Orca"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    Ok(OpenDashboardSourceResult {
        ok: true,
        mode: "orca-app".to_owned(),
        copied_text: None,
        message: "Orca 앱을 열었습니다.".to_owned(),
    })
}

fn open_desktop_target(req: &OpenDashboardSourceRequest) -> Result<OpenDashboardSourceResult, String> {
    let raw_app = req.app.as_deref().unwrap_or("");
    let app_name = normalize_desktop_app_name(raw_app)
        .ok_or_else(|| format!("Unsupported desktop application '{raw_app}'."))?;
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(200).collect::<String>());

    let valid_cwd = req
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty() && Path::new(p).is_absolute() && Path::new(p).exists());

    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("/usr/bin/open");
        cmd.args(["-a", app_name]);
        if let Some(dir) = valid_cwd {
            cmd.arg(dir);
        }
        let _ = cmd.stdout(Stdio::null()).stderr(Stdio::null()).status();
    }

    let copied = title.as_deref().map(copy_to_clipboard).unwrap_or(false);
    let msg = if copied {
        format!("{app_name} 앱을 열고 대화 제목을 복사했습니다.")
    } else {
        format!("{app_name} 앱을 열었습니다.")
    };

    Ok(OpenDashboardSourceResult {
        ok: true,
        mode: "desktop-app".to_owned(),
        copied_text: if copied { title } else { None },
        message: msg,
    })
}

fn open_terminal_target(req: &OpenDashboardSourceRequest) -> Result<OpenDashboardSourceResult, String> {
    let cli = req.cli.as_deref().unwrap_or("");
    let session_id = req.session_id.as_deref().unwrap_or("");
    let resume_cmd = build_cli_resume_command(cli, session_id)?;

    let valid_cwd = req
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty() && Path::new(p).is_absolute() && Path::new(p).is_dir());

    let shell_cmd = match valid_cwd {
        Some(dir) => format!("cd {} && {resume_cmd}", shell_single_quote(dir)),
        None => resume_cmd.clone(),
    };

    #[cfg(target_os = "macos")]
    {
        let script = format!(
            "tell application \"Terminal\"\nactivate\ndo script \"{}\"\nend tell",
            applescript_escape(&shell_cmd)
        );
        if let Ok(status) = Command::new("/usr/bin/osascript")
            .args(["-e", &script])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
        {
            if status.success() {
                return Ok(OpenDashboardSourceResult {
                    ok: true,
                    mode: "terminal-window".to_owned(),
                    copied_text: None,
                    message: format!("새 터미널 창에서 이어 열었습니다 ({resume_cmd})"),
                });
            }
        }
    }

    let copied = copy_to_clipboard(&resume_cmd);
    Ok(OpenDashboardSourceResult {
        ok: true,
        mode: "terminal-copy".to_owned(),
        copied_text: Some(resume_cmd.clone()),
        message: if copied {
            format!("터미널 재개 명령이 복사되었습니다: {resume_cmd}")
        } else {
            format!("재개 명령: {resume_cmd}")
        },
    })
}

#[tauri::command]
pub async fn open_dashboard_source(
    window: WebviewWindow,
    app: AppHandle,
    request: OpenDashboardSourceRequest,
) -> Result<OpenDashboardSourceResult, String> {
    require_local_viewer_origin(&window, &app)?;
    tauri::async_runtime::spawn_blocking(move || match request.kind.as_str() {
        "orca" => open_orca_target(&request),
        "desktop" => open_desktop_target(&request),
        "terminal" => open_terminal_target(&request),
        other => Err(format!("Unsupported dashboard source kind '{other}'.")),
    })
    .await
    .map_err(|err| format!("Failed to open source session: {err}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_cli_resume_commands_and_rejects_shell_injection() {
        assert_eq!(
            build_cli_resume_command("claude", "ses_abc-123.4").unwrap(),
            "claude --resume ses_abc-123.4"
        );
        assert_eq!(
            build_cli_resume_command("codex", "thr_0192").unwrap(),
            "codex resume thr_0192"
        );
        assert_eq!(
            build_cli_resume_command("cursor-agent", "chat_77").unwrap(),
            "cursor-agent --resume chat_77"
        );
        assert_eq!(
            build_cli_resume_command("agy", "1a47c95c-bb81-461e").unwrap(),
            "agy -r 1a47c95c-bb81-461e"
        );

        // Injection attempts and unknown CLIs must fail
        assert!(build_cli_resume_command("claude", "abc; rm -rf /").is_err());
        assert!(build_cli_resume_command("claude", "$(whoami)").is_err());
        assert!(build_cli_resume_command("claude", "abc\nid").is_err());
        assert!(build_cli_resume_command("bash", "valid_id").is_err());
        assert!(build_cli_resume_command("claude", "").is_err());
    }

    #[test]
    fn whitelists_desktop_apps_and_escapes_shell_and_applescript() {
        assert_eq!(normalize_desktop_app_name("Claude"), Some("Claude"));
        assert_eq!(normalize_desktop_app_name("Codex"), Some("ChatGPT"));
        assert_eq!(normalize_desktop_app_name("Cursor"), Some("Cursor"));
        assert_eq!(normalize_desktop_app_name("Antigravity"), Some("Antigravity"));
        assert_eq!(normalize_desktop_app_name("Evil.app"), None);

        assert_eq!(shell_single_quote("/tmp/a'b"), "'/tmp/a'\\''b'");
        assert_eq!(applescript_escape(r#"echo "hi" \x"#), r#"echo \"hi\" \\x"#);
    }
}
