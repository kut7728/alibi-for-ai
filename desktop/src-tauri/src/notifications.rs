use crate::lifecycle;
use crate::tray::{self, is_valid_run_id, truncate_chars, Verdict};
use crate::watcher::{RunNotification, RunNotificationKind};
use serde_json::Value;
use std::collections::HashMap;
use tauri::{AppHandle, Runtime};
use tauri_plugin_notification::NotificationExt;

pub const USER_INFO_RUN_ID_KEY: &str = "runId";
pub const DISABLE_OS_NOTIFICATIONS_ENV: &str = "ALIBAI_DESKTOP_DISABLE_OS_NOTIFICATIONS";

const MAX_NOTIFICATION_PROJECT_CHARS: usize = 32;
const MAX_NOTIFICATION_TITLE_CHARS: usize = 96;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationPayload {
    pub identifier: String,
    pub run_id: String,
    pub title: String,
    pub subtitle: String,
    pub body: String,
}

impl NotificationPayload {
    pub fn from_run_notification(notification: &RunNotification) -> Self {
        let title = match notification.project_name.as_deref() {
            Some(project) if !project.trim().is_empty() => format!(
                "Alibai · {}",
                truncate_chars(project, MAX_NOTIFICATION_PROJECT_CHARS)
            ),
            _ => "Alibai".to_owned(),
        };

        let (event_tag, subtitle) = match notification.kind {
            RunNotificationKind::NewRun => match notification.verdict {
                Verdict::InProgress => ("new", "New run started"),
                Verdict::Pass => ("new-pass", "New run · Holds"),
                Verdict::Fail => ("new-fail", "New run · Broken"),
                Verdict::Info => ("new-info", "New run · Info"),
            },
            RunNotificationKind::VerdictChanged { .. } => match notification.verdict {
                Verdict::Pass => ("verdict-pass", "Run holds"),
                Verdict::Fail => ("verdict-fail", "Run broken"),
                Verdict::Info => ("verdict-info", "Run finished · Info"),
                Verdict::InProgress => ("verdict-in-progress", "Run in progress"),
            },
        };

        let body = format!(
            "{} {}",
            notification.verdict.badge(),
            truncate_chars(&notification.title, MAX_NOTIFICATION_TITLE_CHARS)
        );

        Self {
            identifier: format!("alibai-run-{}-{event_tag}", notification.run_id),
            run_id: notification.run_id.clone(),
            title,
            subtitle: subtitle.to_owned(),
            body,
        }
    }
}

pub fn parse_env_flag(raw: Option<&str>) -> bool {
    matches!(
        raw.map(str::trim)
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

pub fn os_notifications_disabled() -> bool {
    parse_env_flag(std::env::var(DISABLE_OS_NOTIFICATIONS_ENV).ok().as_deref())
}

pub fn extract_run_id_from_extra(extra: &HashMap<String, Value>) -> Option<String> {
    let raw = extra.get(USER_INFO_RUN_ID_KEY)?.as_str()?;
    if is_valid_run_id(raw) {
        Some(raw.to_owned())
    } else {
        None
    }
}

pub fn handle_notification_click<R: Runtime>(app: &AppHandle<R>, run_id: &str) {
    if !is_valid_run_id(run_id) {
        return;
    }
    eprintln!("[alibai-desktop] notification clicked: run_id={run_id}");
    let app_handle = app.clone();
    let run_id_owned = run_id.to_owned();
    let _ = app.run_on_main_thread(move || {
        lifecycle::open_run_in_window(&app_handle, &run_id_owned);
        let _ = tray::refresh_recent_cases(&app_handle);
    });
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{handle_notification_click, NotificationPayload, USER_INFO_RUN_ID_KEY};
    use crate::tray::is_valid_run_id;
    use block2::{DynBlock, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, msg_send, AnyThread};
    use objc2_foundation::{NSBundle, NSDictionary, NSError, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification,
        UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
        UNNotificationSound, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use std::sync::{Mutex, OnceLock};
    use tauri::AppHandle;

    static APP_HANDLE: OnceLock<Mutex<Option<AppHandle>>> = OnceLock::new();

    fn app_handle_slot() -> &'static Mutex<Option<AppHandle>> {
        APP_HANDLE.get_or_init(|| Mutex::new(None))
    }

    /// Returns true only when launched from a bundled macOS `.app` with a valid bundle identifier.
    /// Calling `UNUserNotificationCenter::currentNotificationCenter()` from an unbundled executable
    /// (such as `cargo test` or a raw binary) raises an uncaught ObjC `NSInternalInconsistencyException`.
    pub fn is_running_in_app_bundle() -> bool {
        let bundle = NSBundle::mainBundle();
        let has_id = bundle
            .bundleIdentifier()
            .is_some_and(|id| !id.to_string().is_empty());
        if !has_id {
            return false;
        }
        let url = bundle.bundleURL();
        url.pathExtension()
            .is_some_and(|ext| ext.to_string().eq_ignore_ascii_case("app"))
    }

    pub fn build_user_info(run_id: &str) -> Retained<NSDictionary> {
        let key = NSString::from_str(USER_INFO_RUN_ID_KEY);
        let value = NSString::from_str(run_id);
        let dict = NSDictionary::<NSString, NSString>::from_slices(&[&*key], &[&*value]);
        // SAFETY: NSDictionary<NSString, NSString> is layout-identical to untyped NSDictionary<AnyObject, AnyObject>.
        unsafe { Retained::cast_unchecked(dict) }
    }

    pub fn extract_run_id_from_user_info(user_info: &NSDictionary) -> Option<String> {
        let key = NSString::from_str(USER_INFO_RUN_ID_KEY);
        // SAFETY: NSString is an Objective-C object valid as an NSDictionary key.
        let key_obj: &AnyObject = unsafe { &*(Retained::as_ptr(&key) as *const AnyObject) };
        let value = user_info.objectForKey(key_obj)?;
        let ns_string = value.downcast::<NSString>().ok()?;
        let run_id = ns_string.to_string();
        if is_valid_run_id(&run_id) {
            Some(run_id)
        } else {
            None
        }
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "AlibaiNotificationDelegate"]
        pub struct AlibaiNotificationDelegate;

        unsafe impl NSObjectProtocol for AlibaiNotificationDelegate {}

        unsafe impl UNUserNotificationCenterDelegate for AlibaiNotificationDelegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                completion_handler: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                completion_handler.call((
                    UNNotificationPresentationOptions::Banner
                        | UNNotificationPresentationOptions::List
                        | UNNotificationPresentationOptions::Sound,
                ));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive_response(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                completion_handler: &DynBlock<dyn Fn()>,
            ) {
                let user_info = response.notification().request().content().userInfo();
                if let Some(run_id) = extract_run_id_from_user_info(&user_info) {
                    let app = app_handle_slot()
                        .lock()
                        .ok()
                        .and_then(|guard| guard.clone());
                    if let Some(app_handle) = app {
                        handle_notification_click(&app_handle, &run_id);
                    }
                }
                completion_handler.call(());
            }
        }
    );

    impl AlibaiNotificationDelegate {
        fn new() -> Retained<Self> {
            // SAFETY: Standard NSObject alloc/init on our defined subclass.
            unsafe { msg_send![Self::alloc(), init] }
        }
    }

    /// Retains the `UNUserNotificationCenter` delegate (which is held weakly by macOS)
    /// for the lifetime of the application.
    pub struct RetainedDelegate {
        _delegate: Retained<AlibaiNotificationDelegate>,
    }

    // SAFETY: `AlibaiNotificationDelegate` has no mutable Rust state and is only retained
    // in Tauri app state so ARC does not deallocate it while assigned to `UNUserNotificationCenter`.
    unsafe impl Send for RetainedDelegate {}
    unsafe impl Sync for RetainedDelegate {}

    pub fn setup_center(app: &AppHandle) -> Option<RetainedDelegate> {
        if !is_running_in_app_bundle() {
            eprintln!(
                "[alibai-desktop] unbundled macOS launch detected; skipping UNUserNotificationCenter delegate"
            );
            return None;
        }

        if let Ok(mut guard) = app_handle_slot().lock() {
            *guard = Some(app.clone());
        }

        let delegate = AlibaiNotificationDelegate::new();
        let center = UNUserNotificationCenter::currentNotificationCenter();
        let proto = ProtocolObject::from_ref(&*delegate);
        center.setDelegate(Some(proto));

        let auth_block = RcBlock::new(|granted: Bool, error: *mut NSError| {
            if !error.is_null() {
                // SAFETY: Non-null NSError pointer provided by UserNotifications completion handler.
                let err = unsafe { &*error };
                eprintln!(
                    "[alibai-desktop] notification authorization error: {}",
                    err.localizedDescription()
                );
            } else {
                eprintln!(
                    "[alibai-desktop] notification authorization granted={}",
                    granted.as_bool()
                );
            }
        });
        center.requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert
                | UNAuthorizationOptions::Sound
                | UNAuthorizationOptions::Badge,
            &auth_block,
        );

        Some(RetainedDelegate {
            _delegate: delegate,
        })
    }

    pub fn deliver(payload: &NotificationPayload) -> bool {
        if !is_running_in_app_bundle() {
            return false;
        }

        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&payload.title));
        content.setSubtitle(&NSString::from_str(&payload.subtitle));
        content.setBody(&NSString::from_str(&payload.body));
        content.setSound(Some(&UNNotificationSound::defaultSound()));

        let user_info = build_user_info(&payload.run_id);
        // SAFETY: `user_info` contains NSString keys and NSString values (property-list types).
        unsafe {
            content.setUserInfo(&user_info);
        }

        let identifier = NSString::from_str(&payload.identifier);
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &identifier,
            &content,
            None,
        );

        let run_id_for_log = payload.run_id.clone();
        let completion = RcBlock::new(move |error: *mut NSError| {
            if !error.is_null() {
                // SAFETY: Non-null NSError pointer provided by UserNotifications completion handler.
                let err = unsafe { &*error };
                eprintln!(
                    "[alibai-desktop] failed to deliver macOS notification for run_id={run_id_for_log}: {}",
                    err.localizedDescription()
                );
            }
        });

        let center = UNUserNotificationCenter::currentNotificationCenter();
        center.addNotificationRequest_withCompletionHandler(&request, Some(&completion));
        true
    }
}

#[derive(Default)]
pub struct NotificationState {
    #[cfg(target_os = "macos")]
    delegate: std::sync::Mutex<Option<macos::RetainedDelegate>>,
}

pub fn setup_notifications(app: &AppHandle) {
    // Register click/action callback on tauri-plugin-notification (used on non-macOS
    // desktop targets and kept wired uniformly alongside our macOS UNUserNotificationCenter delegate).
    let app_for_plugin = app.clone();
    let _ = app.notification().on_action(move |action| {
        if let Some(notification) = action.notification() {
            if let Some(run_id) = extract_run_id_from_extra(notification.extra()) {
                handle_notification_click(&app_for_plugin, &run_id);
            }
        }
    });

    #[cfg(target_os = "macos")]
    {
        if os_notifications_disabled() {
            eprintln!(
                "[alibai-desktop] OS notifications disabled via {DISABLE_OS_NOTIFICATIONS_ENV}"
            );
            return;
        }
        if let Some(retained) = macos::setup_center(app) {
            use tauri::Manager;
            if let Ok(mut guard) = app.state::<NotificationState>().delegate.lock() {
                *guard = Some(retained);
            }
        }
    }
}

pub fn dispatch_run_notification<R: Runtime>(app: &AppHandle<R>, notification: &RunNotification) {
    let payload = NotificationPayload::from_run_notification(notification);
    eprintln!(
        "[alibai-desktop] notification: kind={:?} run_id={} title={:?} subtitle={:?} body={:?}",
        notification.kind, payload.run_id, payload.title, payload.subtitle, payload.body
    );

    if os_notifications_disabled() {
        return;
    }

    #[cfg(target_os = "macos")]
    {
        if macos::deliver(&payload) {
            return;
        }
        eprintln!(
            "[alibai-desktop] notification skipped OS delivery (unbundled fallback): run_id={}",
            payload.run_id
        );
        let _ = app;
    }

    #[cfg(not(target_os = "macos"))]
    {
        let body = format!("{} — {}", payload.subtitle, payload.body);
        if let Err(err) = app
            .notification()
            .builder()
            .title(&payload.title)
            .body(&body)
            .extra(USER_INFO_RUN_ID_KEY, payload.run_id.as_str())
            .show()
        {
            eprintln!(
                "[alibai-desktop] failed to deliver desktop notification for run_id={}: {err}",
                payload.run_id
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::watcher::RunStatus;

    #[test]
    fn formats_new_run_and_verdict_changed_notifications() {
        let new_running = RunNotification {
            run_id: "11111111-1111-4111-8111-000000000001".into(),
            title: "Verify checkout rounding".into(),
            project_name: Some("web-shop".into()),
            status: RunStatus::Running,
            verdict: Verdict::InProgress,
            kind: RunNotificationKind::NewRun,
        };
        let payload = NotificationPayload::from_run_notification(&new_running);
        assert_eq!(payload.title, "Alibai · web-shop");
        assert_eq!(payload.subtitle, "New run started");
        assert_eq!(payload.body, "… Verify checkout rounding");
        assert_eq!(
            payload.identifier,
            "alibai-run-11111111-1111-4111-8111-000000000001-new"
        );

        let verdict_pass = RunNotification {
            run_id: "11111111-1111-4111-8111-000000000001".into(),
            title: "Verify checkout rounding".into(),
            project_name: None,
            status: RunStatus::Finished,
            verdict: Verdict::Pass,
            kind: RunNotificationKind::VerdictChanged {
                previous: Verdict::InProgress,
            },
        };
        let payload_pass = NotificationPayload::from_run_notification(&verdict_pass);
        assert_eq!(payload_pass.title, "Alibai");
        assert_eq!(payload_pass.subtitle, "Run holds");
        assert_eq!(payload_pass.body, "✓ Verify checkout rounding");
        assert_eq!(
            payload_pass.identifier,
            "alibai-run-11111111-1111-4111-8111-000000000001-verdict-pass"
        );

        let verdict_fail = RunNotification {
            verdict: Verdict::Fail,
            ..verdict_pass
        };
        let payload_fail = NotificationPayload::from_run_notification(&verdict_fail);
        assert_eq!(payload_fail.subtitle, "Run broken");
        assert_eq!(payload_fail.body, "✕ Verify checkout rounding");
    }

    #[test]
    fn parses_disable_env_flags_and_validates_extra_run_id() {
        assert!(parse_env_flag(Some("1")));
        assert!(parse_env_flag(Some("TRUE")));
        assert!(parse_env_flag(Some(" yes ")));
        assert!(!parse_env_flag(Some("0")));
        assert!(!parse_env_flag(Some("false")));
        assert!(!parse_env_flag(None));

        let mut extra = HashMap::new();
        extra.insert(
            USER_INFO_RUN_ID_KEY.into(),
            Value::String("22222222-2222-4222-8222-000000000002".into()),
        );
        assert_eq!(
            extract_run_id_from_extra(&extra).as_deref(),
            Some("22222222-2222-4222-8222-000000000002")
        );

        extra.insert(USER_INFO_RUN_ID_KEY.into(), Value::String("not-a-uuid".into()));
        assert_eq!(extract_run_id_from_extra(&extra), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_user_info_round_trips_valid_run_id_and_rejects_invalid() {
        let valid = "33333333-3333-4333-8333-000000000003";
        let dict = macos::build_user_info(valid);
        assert_eq!(
            macos::extract_run_id_from_user_info(&dict).as_deref(),
            Some(valid)
        );

        let invalid = macos::build_user_info("not-a-valid-uuid");
        assert_eq!(macos::extract_run_id_from_user_info(&invalid), None);

        // Cargo test executable is unbundled, so is_running_in_app_bundle must return false safely.
        assert!(!macos::is_running_in_app_bundle());
    }
}
