#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod protection;

use std::sync::atomic::{AtomicU32, Ordering};
use tauri::{AppHandle, LogicalSize, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

const TITLE: &str = "Реплика — D00";
const SHORTCUT: &str = "Ctrl+Alt+Shift+F8";
const WINDOW_PREFIX: &str = "spike-";
const WIDTH: f64 = 540.0;
const COMPACT_HEIGHT: f64 = 244.0;
const EXPANDED_HEIGHT: f64 = 420.0;
static WINDOW_NUMBER: AtomicU32 = AtomicU32::new(0);

struct ControlMode(bool);

fn new_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let number = WINDOW_NUMBER.fetch_add(1, Ordering::Relaxed);
    WebviewWindowBuilder::new(
        app,
        format!("{WINDOW_PREFIX}{number}"),
        WebviewUrl::App("index.html".into()),
    )
    .title(TITLE)
    .inner_size(WIDTH, COMPACT_HEIGHT)
    .position(140.0, 140.0)
    .maximizable(false)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .build()
}

#[tauri::command]
fn control_mode(mode: tauri::State<'_, ControlMode>) -> bool {
    mode.0
}

#[tauri::command]
async fn probe_exclusion(window: WebviewWindow, apply: bool) -> Result<bool, String> {
    if window.state::<ControlMode>().0 {
        return Ok(apply);
    }
    protection::probe(window, apply).await
}

#[tauri::command]
fn toggle_spike_mode(window: WebviewWindow) -> Result<(), String> {
    let scale = window.scale_factor().map_err(|error| error.to_string())?;
    let size = window.inner_size().map_err(|error| error.to_string())?;
    let expanded = size.to_logical::<f64>(scale).height < (COMPACT_HEIGHT + EXPANDED_HEIGHT) / 2.0;
    let height = if expanded {
        EXPANDED_HEIGHT
    } else {
        COMPACT_HEIGHT
    };
    window
        .set_size(LogicalSize::new(WIDTH, height))
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn recreate_spike(window: WebviewWindow) -> Result<(), String> {
    let app = window.app_handle().clone();
    let (send, result) = tauri::async_runtime::channel(1);
    let main = app.clone();
    app.run_on_main_thread(move || {
        let replaced = new_window(&main).and_then(|replacement| {
            if let Err(error) = window.destroy() {
                let _ = replacement.destroy();
                return Err(error);
            }
            Ok(())
        });
        let _ = send.try_send(replaced.map_err(|error| error.to_string()));
    })
    .map_err(|error| error.to_string())?;
    let mut result = result;
    result
        .recv()
        .await
        .ok_or("Window replacement interrupted")?
}

#[tauri::command]
fn quit_spike(app: AppHandle) {
    app.exit(0);
}

fn main() {
    tauri::Builder::default()
        .manage(ControlMode(std::env::args().any(|arg| arg == "--control")))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _, event| {
                    if event.state == ShortcutState::Pressed {
                        for window in app.webview_windows().into_values() {
                            if window.label().starts_with(WINDOW_PREFIX) {
                                if let Err(error) = toggle_spike_mode(window) {
                                    eprintln!("D00: shortcut resize failed: {error}");
                                }
                            }
                        }
                    }
                })
                .build(),
        )
        .setup(|app| {
            if let Err(error) = app.global_shortcut().register(SHORTCUT) {
                eprintln!("D00: global shortcut unavailable: {error}");
            }
            new_window(app.handle())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            control_mode,
            probe_exclusion,
            toggle_spike_mode,
            recreate_spike,
            quit_spike
        ])
        .run(tauri::generate_context!())
        .expect("cannot start Replika D00");
}
