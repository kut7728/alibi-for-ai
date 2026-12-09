mod sidecar;

use sidecar::{resolve_assets_dir, resolve_sidecar_path, SidecarProcess};
use std::sync::Mutex;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

struct SidecarState(Mutex<Option<SidecarProcess>>);

impl SidecarState {
    fn shutdown(&self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(mut proc) = guard.take() {
                proc.shutdown();
            }
        }
    }
}

fn configured_port() -> u16 {
    std::env::var("ALIBAI_DESKTOP_PORT")
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .unwrap_or(0)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(SidecarState(Mutex::new(None)))
        .setup(|app| {
            let sidecar_bin = resolve_sidecar_path()?;
            let resource_dir = app.path().resource_dir().ok();
            let assets_dir = resolve_assets_dir(resource_dir.as_deref());
            let (sidecar, ready) =
                SidecarProcess::spawn(&sidecar_bin, assets_dir.as_deref(), configured_port())?;
            let url = ready.parsed_url()?;

            eprintln!(
                "[alibai-desktop] sidecar pid={} listening at {}",
                sidecar.pid(),
                url
            );

            {
                let state = app.state::<SidecarState>();
                let mut guard = state
                    .0
                    .lock()
                    .map_err(|_| "Failed to lock sidecar state".to_string())?;
                *guard = Some(sidecar);
            }

            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Alibai")
                .inner_size(1280.0, 840.0)
                .min_inner_size(640.0, 480.0)
                .build()?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Alibai desktop application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            app_handle.state::<SidecarState>().shutdown();
        }
    });
}
