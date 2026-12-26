use crate::require_local_viewer_origin;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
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
    pub orca_session_id: Option<String>,
    #[allow(dead_code)]
    pub worktree_path: Option<String>,
    pub open_scope: Option<String>,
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
    pub opened: bool,
    pub copied: bool,
    pub scope: String,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verified_resume_cmd: Option<String>,
    pub copied_text: Option<String>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Validates session IDs, chat IDs, and terminal handles.
/// Rejects leading `-` to prevent CLI option injection (P1-5).
pub fn is_safe_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && !value.starts_with('-')
        && value.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':')
        })
}

/// Validates Orca bot names passed to `--bot`.
/// Rejects leading `-` and shell/control characters (P1-5).
pub fn is_safe_bot_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && !value.starts_with('-')
        && !value
            .chars()
            .any(|c| c.is_control() || matches!(c, ';' | '|' | '&' | '$' | '`' | '"' | '\''))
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

pub fn validate_existing_dir(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err("Project path must be an absolute directory.".to_owned());
    }
    if !path.is_dir() {
        return Err("Project path does not exist or is not a directory.".to_owned());
    }
    Ok(Some(trimmed.to_owned()))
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

/// Returns true if a path points to a macOS `.app/Contents/MacOS/` GUI binary
/// (which on case-insensitive APFS matches `orca` -> `Orca` and launches GUI instead of CLI).
pub fn is_macos_app_gui_binary(path: &Path) -> bool {
    let normalized = path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    normalized.contains(".app/contents/macos/")
}

/// Resolves the Orca CLI wrapper binary (P1-1).
/// Precedence matches `src/dashboard/util.ts`:
/// 1. `ALIBAI_ORCA_BIN`
/// 2. `ORCA_CLI_COMMAND`
/// 3. `/Applications/Orca.app/Contents/Resources/bin/orca` & `~/Applications/...`
/// 4. `PATH` entries (excluding `.app/Contents/MacOS/`)
/// 5. `/opt/homebrew/bin/orca`, `/usr/local/bin/orca`, `~/.local/bin/orca`
pub fn resolve_orca_bin_with_candidates(
    alibai_orca_bin: Option<&str>,
    orca_cli_command: Option<&str>,
    path_env: Option<&str>,
    preferred_candidates: &[PathBuf],
    fallback_candidates: &[PathBuf],
) -> String {
    let is_valid_cli = |candidate: &Path| -> bool {
        candidate.is_file() && !is_macos_app_gui_binary(candidate)
    };

    for env_val in [alibai_orca_bin, orca_cli_command] {
        if let Some(raw) = env_val.map(str::trim).filter(|s| !s.is_empty()) {
            let p = Path::new(raw);
            if is_valid_cli(p) {
                return raw.to_owned();
            }
        }
    }

    for candidate in preferred_candidates {
        if is_valid_cli(candidate) {
            return candidate.to_string_lossy().into_owned();
        }
    }

    if let Some(path_str) = path_env {
        for dir in std::env::split_paths(path_str) {
            let candidate = dir.join("orca");
            if is_valid_cli(&candidate) {
                return candidate.to_string_lossy().into_owned();
            }
        }
    }

    for candidate in fallback_candidates {
        if is_valid_cli(candidate) {
            return candidate.to_string_lossy().into_owned();
        }
    }

    "orca".to_owned()
}

pub fn resolve_orca_bin_from(
    alibai_orca_bin: Option<&str>,
    orca_cli_command: Option<&str>,
    path_env: Option<&str>,
    home_dir: Option<&Path>,
) -> String {
    let mut preferred = vec![PathBuf::from(
        "/Applications/Orca.app/Contents/Resources/bin/orca",
    )];
    if let Some(home) = home_dir {
        preferred.push(home.join("Applications/Orca.app/Contents/Resources/bin/orca"));
    }
    let mut fallbacks = vec![
        PathBuf::from("/opt/homebrew/bin/orca"),
        PathBuf::from("/usr/local/bin/orca"),
    ];
    if let Some(home) = home_dir {
        fallbacks.push(home.join(".local/bin/orca"));
    }
    resolve_orca_bin_with_candidates(
        alibai_orca_bin,
        orca_cli_command,
        path_env,
        &preferred,
        &fallbacks,
    )
}

fn resolve_orca_bin() -> String {
    let alibai_bin = std::env::var("ALIBAI_ORCA_BIN").ok();
    let orca_cli = std::env::var("ORCA_CLI_COMMAND").ok();
    let path_env = std::env::var("PATH").ok();
    let home_dir = std::env::var_os("HOME").map(PathBuf::from);
    resolve_orca_bin_from(
        alibai_bin.as_deref(),
        orca_cli.as_deref(),
        path_env.as_deref(),
        home_dir.as_deref(),
    )
}

trait SystemRunner {
    fn run_status(&self, program: &str, args: &[&str]) -> Result<(), String>;
    fn copy_clipboard(&self, text: &str) -> Result<(), String>;
}

struct OsRunner;

impl SystemRunner for OsRunner {
    fn run_status(&self, program: &str, args: &[&str]) -> Result<(), String> {
        let output = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .map_err(|err| format!("{program} 실행 실패: {err}"))?;
        if output.status.success() {
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            let code = output
                .status
                .code()
                .map(|c| c.to_string())
                .unwrap_or_else(|| "signal".to_owned());
            if stderr.is_empty() {
                Err(format!("{program} 종료 코드 {code}"))
            } else {
                Err(format!("{program} 종료 코드 {code}: {stderr}"))
            }
        }
    }

    fn copy_clipboard(&self, text: &str) -> Result<(), String> {
        if text.is_empty() {
            return Err("복사할 내용이 없습니다.".to_owned());
        }
        #[cfg(target_os = "macos")]
        {
            let mut child = Command::new("/usr/bin/pbcopy")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|err| format!("pbcopy 실행 실패: {err}"))?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin
                    .write_all(text.as_bytes())
                    .map_err(|err| format!("pbcopy 입력 실패: {err}"))?;
            }
            let output = child
                .wait_with_output()
                .map_err(|err| format!("pbcopy 대기 실패: {err}"))?;
            if output.status.success() {
                Ok(())
            } else {
                Err(format!(
                    "pbcopy 종료 코드 {}",
                    output.status.code().unwrap_or(-1)
                ))
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = text;
            Err("이 플랫폼에서는 자동 클립보드 복사를 지원하지 않습니다.".to_owned())
        }
    }
}

fn open_orca_target_with(
    req: &OpenDashboardSourceRequest,
    orca_bin: &str,
    runner: &dyn SystemRunner,
) -> Result<OpenDashboardSourceResult, String> {
    let mut direct_error: Option<String> = None;

    if let Some(handle) = req
        .terminal_handle
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !is_safe_identifier(handle) {
            return Err("Invalid Orca terminal handle.".to_owned());
        }
        match runner.run_status(orca_bin, &["terminal", "switch", "--terminal", handle]) {
            Ok(()) => {
                return Ok(OpenDashboardSourceResult {
                    ok: true,
                    opened: true,
                    copied: false,
                    scope: "direct".to_owned(),
                    mode: "orca-terminal".to_owned(),
                    verified_resume_cmd: None,
                    copied_text: None,
                    message: "Orca 터미널 세션으로 이동했습니다.".to_owned(),
                    error: None,
                });
            }
            Err(err) => {
                direct_error = Some(err);
            }
        }
    }

    if let Some(chat_id) = req
        .chat_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !is_safe_identifier(chat_id) {
            return Err("Invalid Orca chat ID.".to_owned());
        }
        let mut args = vec!["bot", "chats", "open", chat_id];
        let clean_bot = req
            .bot_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(bot_name) = clean_bot {
            if !is_safe_bot_name(bot_name) {
                return Err("Invalid Orca bot name.".to_owned());
            }
            args.push("--bot");
            args.push(bot_name);
        }
        args.push("--focus");
        match runner.run_status(orca_bin, &args) {
            Ok(()) => {
                return Ok(OpenDashboardSourceResult {
                    ok: true,
                    opened: true,
                    copied: false,
                    scope: "direct".to_owned(),
                    mode: "orca-chat".to_owned(),
                    verified_resume_cmd: None,
                    copied_text: None,
                    message: "Orca 원본 대화로 이동했습니다.".to_owned(),
                    error: None,
                });
            }
            Err(err) => {
                direct_error = Some(err);
            }
        }
    }

    // App-only open (either explicitly requested as app_only or fallback after direct CLI failed)
    let app_open_res = runner.run_status("/usr/bin/open", &["-a", "Orca"]);
    match app_open_res {
        Ok(()) => {
            let is_fallback = direct_error.is_some();
            let message = if is_fallback {
                "직접 세션 이동에 실패해 Orca 앱만 열었습니다. 앱에서 세션을 선택하세요.".to_owned()
            } else if req.open_scope.as_deref() == Some("app_only") {
                "Orca 앱을 열었습니다. 이 워커 세션은 직접 이동 핸들이 없어 앱에서 선택해야 합니다.".to_owned()
            } else {
                "Orca 앱을 열었습니다.".to_owned()
            };
            Ok(OpenDashboardSourceResult {
                ok: !is_fallback,
                opened: true,
                copied: false,
                scope: "app_only".to_owned(),
                mode: "orca-app".to_owned(),
                verified_resume_cmd: None,
                copied_text: None,
                message,
                error: direct_error,
            })
        }
        Err(app_err) => {
            let combined_err = match direct_error {
                Some(d) => format!("{d}; {app_err}"),
                None => app_err,
            };
            Ok(OpenDashboardSourceResult {
                ok: false,
                opened: false,
                copied: false,
                scope: "none".to_owned(),
                mode: "orca-failed".to_owned(),
                verified_resume_cmd: None,
                copied_text: None,
                message: "Orca 세션을 열지 못했습니다.".to_owned(),
                error: Some(combined_err),
            })
        }
    }
}

fn open_desktop_target_with(
    req: &OpenDashboardSourceRequest,
    runner: &dyn SystemRunner,
) -> Result<OpenDashboardSourceResult, String> {
    let raw_app = req.app.as_deref().unwrap_or("");
    let app_name = normalize_desktop_app_name(raw_app)
        .ok_or_else(|| format!("Unsupported desktop application '{raw_app}'."))?;
    let valid_cwd = validate_existing_dir(req.cwd.as_deref())?;
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(200).collect::<String>());

    let mut open_args = vec!["-a", app_name];
    if let Some(dir) = valid_cwd.as_deref() {
        open_args.push(dir);
    }
    let open_res = runner.run_status("/usr/bin/open", &open_args);
    let opened = open_res.is_ok();

    let copy_res = match title.as_deref() {
        Some(t) => Some(runner.copy_clipboard(t)),
        None => None,
    };
    let copied = matches!(copy_res, Some(Ok(())));

    if !opened {
        let err = open_res.err().unwrap_or_else(|| format!("{app_name} 앱 실행 실패"));
        return Ok(OpenDashboardSourceResult {
            ok: false,
            opened: false,
            copied,
            scope: if copied {
                "clipboard_only".to_owned()
            } else {
                "none".to_owned()
            },
            mode: "desktop-app-failed".to_owned(),
            verified_resume_cmd: None,
            copied_text: if copied { title } else { None },
            message: if copied {
                format!("{app_name} 앱을 열지 못했지만 대화 제목은 복사했습니다.")
            } else {
                format!("{app_name} 앱을 열지 못했습니다.")
            },
            error: Some(err),
        });
    }

    let copy_err = match copy_res {
        Some(Err(e)) => Some(e),
        _ => None,
    };
    let msg = if copied {
        format!("{app_name} 앱을 열고 대화 제목을 복사했습니다.")
    } else if copy_err.is_some() {
        format!("{app_name} 앱을 열었습니다. (제목 복사 실패)")
    } else {
        format!("{app_name} 앱을 열었습니다.")
    };

    Ok(OpenDashboardSourceResult {
        ok: true,
        opened: true,
        copied,
        scope: "app_only".to_owned(),
        mode: "desktop-app".to_owned(),
        verified_resume_cmd: None,
        copied_text: if copied { title } else { None },
        message: msg,
        error: copy_err,
    })
}

fn open_terminal_target_with(
    req: &OpenDashboardSourceRequest,
    runner: &dyn SystemRunner,
) -> Result<OpenDashboardSourceResult, String> {
    let cli = req.cli.as_deref().unwrap_or("");
    let session_id = req.session_id.as_deref().unwrap_or("");
    let resume_cmd = build_cli_resume_command(cli, session_id)?;
    let valid_cwd = validate_existing_dir(req.cwd.as_deref())?;

    let shell_cmd = match valid_cwd.as_deref() {
        Some(dir) => format!("cd {} && {resume_cmd}", shell_single_quote(dir)),
        None => resume_cmd.clone(),
    };

    let script = format!(
        "tell application \"Terminal\"\nactivate\ndo script \"{}\"\nend tell",
        applescript_escape(&shell_cmd)
    );
    let term_res = runner.run_status("/usr/bin/osascript", &["-e", &script]);
    if term_res.is_ok() {
        return Ok(OpenDashboardSourceResult {
            ok: true,
            opened: true,
            copied: false,
            scope: "direct".to_owned(),
            mode: "terminal-window".to_owned(),
            verified_resume_cmd: Some(resume_cmd.clone()),
            copied_text: None,
            message: format!("새 터미널에 재개 명령을 전달했습니다 ({resume_cmd})"),
            error: None,
        });
    }

    let term_err = term_res.err().unwrap_or_else(|| "터미널 실행 실패".to_owned());
    match runner.copy_clipboard(&resume_cmd) {
        Ok(()) => Ok(OpenDashboardSourceResult {
            ok: true,
            opened: false,
            copied: true,
            scope: "clipboard_only".to_owned(),
            mode: "terminal-copy".to_owned(),
            verified_resume_cmd: Some(resume_cmd.clone()),
            copied_text: Some(resume_cmd.clone()),
            message: format!("새 터미널 실행에 실패해 재개 명령을 복사했습니다: {resume_cmd}"),
            error: Some(term_err),
        }),
        Err(copy_err) => Ok(OpenDashboardSourceResult {
            ok: false,
            opened: false,
            copied: false,
            scope: "none".to_owned(),
            mode: "terminal-failed".to_owned(),
            verified_resume_cmd: Some(resume_cmd),
            copied_text: None,
            message: "새 터미널 실행과 클립보드 복사에 모두 실패했습니다.".to_owned(),
            error: Some(format!("{term_err}; {copy_err}")),
        }),
    }
}

#[tauri::command]
pub async fn open_dashboard_source(
    window: WebviewWindow,
    app: AppHandle,
    request: OpenDashboardSourceRequest,
) -> Result<OpenDashboardSourceResult, String> {
    require_local_viewer_origin(&window, &app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let runner = OsRunner;
        match request.kind.as_str() {
            "orca" => {
                let orca_bin = resolve_orca_bin();
                open_orca_target_with(&request, &orca_bin, &runner)
            }
            "desktop" => open_desktop_target_with(&request, &runner),
            "terminal" => open_terminal_target_with(&request, &runner),
            other => Err(format!("Unsupported dashboard source kind '{other}'.")),
        }
    })
    .await
    .map_err(|err| format!("Failed to open source session: {err}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct MockRunner {
        status_results: RefCell<Vec<Result<(), String>>>,
        copy_result: Result<(), String>,
        invocations: RefCell<Vec<(String, Vec<String>)>>,
    }

    impl MockRunner {
        fn new(status_results: Vec<Result<(), String>>, copy_result: Result<(), String>) -> Self {
            Self {
                status_results: RefCell::new(status_results),
                copy_result,
                invocations: RefCell::new(Vec::new()),
            }
        }
    }

    impl SystemRunner for MockRunner {
        fn run_status(&self, program: &str, args: &[&str]) -> Result<(), String> {
            self.invocations.borrow_mut().push((
                program.to_owned(),
                args.iter().map(|s| (*s).to_owned()).collect(),
            ));
            let mut q = self.status_results.borrow_mut();
            if q.is_empty() {
                Ok(())
            } else {
                q.remove(0)
            }
        }

        fn copy_clipboard(&self, _text: &str) -> Result<(), String> {
            self.copy_result.clone()
        }
    }

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "alibai-dash-open-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn validates_cli_resume_commands_and_rejects_option_and_shell_injection() {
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

        // P1-5: Leading '-' CLI option injection MUST be rejected
        assert!(build_cli_resume_command("claude", "--dangerously-skip-permissions").is_err());
        assert!(build_cli_resume_command("codex", "-c").is_err());
        assert!(!is_safe_identifier("-foo"));
        assert!(!is_safe_bot_name("--evil"));

        // Shell injection and unknown CLIs must fail
        assert!(build_cli_resume_command("claude", "abc; rm -rf /").is_err());
        assert!(build_cli_resume_command("claude", "$(whoami)").is_err());
        assert!(build_cli_resume_command("claude", "abc\nid").is_err());
        assert!(build_cli_resume_command("bash", "valid_id").is_err());
        assert!(build_cli_resume_command("claude", "").is_err());
    }

    #[test]
    fn rejects_non_directory_and_relative_project_paths() {
        let root = make_temp_dir("cwd-check");
        let file_path = root.join("not-a-dir.txt");
        fs::write(&file_path, "hi").unwrap();

        assert!(validate_existing_dir(Some(root.to_str().unwrap())).is_ok());
        assert!(validate_existing_dir(Some(file_path.to_str().unwrap())).is_err());
        assert!(validate_existing_dir(Some("relative/dir")).is_err());
        assert!(validate_existing_dir(Some("/nonexistent/alibai/path/99999")).is_err());

        let runner = MockRunner::new(vec![Ok(())], Ok(()));
        let desktop_req = OpenDashboardSourceRequest {
            kind: "desktop".to_owned(),
            chat_id: None,
            bot_name: None,
            terminal_handle: None,
            orca_session_id: None,
            worktree_path: None,
            open_scope: Some("app_only".to_owned()),
            app: Some("Cursor".to_owned()),
            cwd: Some(file_path.to_string_lossy().into_owned()),
            title: Some("Sample".to_owned()),
            cli: None,
            session_id: None,
        };
        assert!(open_desktop_target_with(&desktop_req, &runner).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_orca_cli_wrapper_and_never_selects_macos_gui_binary() {
        let root = make_temp_dir("orca-bin");
        let gui_bin = root.join("Orca.app/Contents/MacOS/orca");
        let cli_bin = root.join("Orca.app/Contents/Resources/bin/orca");
        fs::create_dir_all(gui_bin.parent().unwrap()).unwrap();
        fs::create_dir_all(cli_bin.parent().unwrap()).unwrap();
        fs::write(&gui_bin, "#!/bin/sh\n").unwrap();
        fs::write(&cli_bin, "#!/bin/sh\n").unwrap();

        assert!(is_macos_app_gui_binary(&gui_bin));
        assert!(!is_macos_app_gui_binary(&cli_bin));

        // Even if ALIBAI_ORCA_BIN points to GUI binary, it is skipped in favor of ORCA_CLI_COMMAND
        let chosen = resolve_orca_bin_from(
            Some(gui_bin.to_str().unwrap()),
            Some(cli_bin.to_str().unwrap()),
            None,
            Some(&root),
        );
        assert_eq!(chosen, cli_bin.to_string_lossy());

        // PATH containing GUI binary dir must skip GUI binary
        let path_with_gui = format!(
            "{}:{}",
            gui_bin.parent().unwrap().display(),
            cli_bin.parent().unwrap().display()
        );
        let chosen_from_path =
            resolve_orca_bin_with_candidates(None, None, Some(&path_with_gui), &[], &[]);
        assert_eq!(chosen_from_path, cli_bin.to_string_lossy());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reports_honest_failure_when_child_commands_exit_nonzero() {
        // Desktop open fails and clipboard fails -> ok=false, opened=false, copied=false
        let fail_runner = MockRunner::new(
            vec![Err("open exit 1".to_owned())],
            Err("pbcopy exit 1".to_owned()),
        );
        let desktop_req = OpenDashboardSourceRequest {
            kind: "desktop".to_owned(),
            chat_id: None,
            bot_name: None,
            terminal_handle: None,
            orca_session_id: None,
            worktree_path: None,
            open_scope: Some("app_only".to_owned()),
            app: Some("Cursor".to_owned()),
            cwd: None,
            title: Some("Sample".to_owned()),
            cli: None,
            session_id: None,
        };
        let res = open_desktop_target_with(&desktop_req, &fail_runner).unwrap();
        assert!(!res.ok);
        assert!(!res.opened);
        assert!(!res.copied);
        assert_eq!(res.scope, "none");
        assert!(res.error.is_some());

        // Orca direct terminal switch fails, fallback app open succeeds -> ok=false, opened=true, scope=app_only
        let fallback_runner = MockRunner::new(
            vec![Err("orca switch exit 1".to_owned()), Ok(())],
            Ok(()),
        );
        let orca_req = OpenDashboardSourceRequest {
            kind: "orca".to_owned(),
            chat_id: None,
            bot_name: None,
            terminal_handle: Some("term_123".to_owned()),
            orca_session_id: None,
            worktree_path: None,
            open_scope: Some("direct".to_owned()),
            app: None,
            cwd: None,
            title: None,
            cli: None,
            session_id: None,
        };
        let orca_res = open_orca_target_with(&orca_req, "/fake/bin/orca", &fallback_runner).unwrap();
        assert!(!orca_res.ok);
        assert!(orca_res.opened);
        assert_eq!(orca_res.scope, "app_only");
        assert!(orca_res.error.unwrap().contains("orca switch exit 1"));

        // Terminal osascript fails, clipboard succeeds -> ok=true, opened=false, copied=true, scope=clipboard_only
        let term_copy_runner = MockRunner::new(vec![Err("osascript denied".to_owned())], Ok(()));
        let term_req = OpenDashboardSourceRequest {
            kind: "terminal".to_owned(),
            chat_id: None,
            bot_name: None,
            terminal_handle: None,
            orca_session_id: None,
            worktree_path: None,
            open_scope: Some("direct".to_owned()),
            app: None,
            cwd: None,
            title: None,
            cli: Some("codex".to_owned()),
            session_id: Some("thr_42".to_owned()),
        };
        let term_res = open_terminal_target_with(&term_req, &term_copy_runner).unwrap();
        assert!(term_res.ok);
        assert!(!term_res.opened);
        assert!(term_res.copied);
        assert_eq!(term_res.scope, "clipboard_only");
        assert_eq!(term_res.verified_resume_cmd.as_deref(), Some("codex resume thr_42"));

        // B-3: Terminal osascript succeeds -> honest "delivered command" wording (never claims resume succeeded)
        let term_ok_runner = MockRunner::new(vec![Ok(())], Ok(()));
        let term_ok_res = open_terminal_target_with(&term_req, &term_ok_runner).unwrap();
        assert!(term_ok_res.ok);
        assert!(term_ok_res.opened);
        assert_eq!(term_ok_res.mode, "terminal-window");
        assert_eq!(
            term_ok_res.message,
            "새 터미널에 재개 명령을 전달했습니다 (codex resume thr_42)"
        );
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
