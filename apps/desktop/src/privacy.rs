use serde::Serialize;
use tauri::WebviewWindow;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Checking,
    Verified,
    Unsupported,
    Lost,
    Visible,
}

#[derive(Clone, Copy, Serialize)]
pub struct State {
    pub status: Status,
    pub generation: u64,
}

impl State {
    pub fn allows_account(self, generation: u64) -> bool {
        self.generation == generation && matches!(self.status, Status::Verified | Status::Visible)
    }

    pub fn accept_visible(self, generation: u64) -> Option<Self> {
        (self.generation == generation && matches!(self.status, Status::Unsupported | Status::Lost))
            .then(|| Self { status: Status::Visible, generation: self.generation + 1 })
    }
}

#[cfg(target_os = "linux")]
async fn native_id(window: &WebviewWindow) -> Option<u64> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};

    if std::env::var("XDG_SESSION_TYPE").as_deref() != Ok("x11") {
        return None;
    }
    let (send, mut receive) = tauri::async_runtime::channel(1);
    let native = window.clone();
    if window
        .run_on_main_thread(move || {
            let id = native
                .window_handle()
                .ok()
                .and_then(|handle| match handle.as_raw() {
                    RawWindowHandle::Xlib(xlib) => Some(xlib.window as u64),
                    RawWindowHandle::Xcb(xcb) => Some(u64::from(xcb.window.get())),
                    _ => None,
                });
            let _ = send.try_send(id);
        })
        .is_err()
    {
        return None;
    }
    receive.recv().await.flatten()
}

#[cfg(target_os = "linux")]
pub async fn native_action(window: &WebviewWindow, action: &'static str) -> bool {
    use tauri::{path::BaseDirectory, Manager};

    let Ok(executable) = window
        .path()
        .resolve("platform/replika-protection", BaseDirectory::Resource)
    else {
        return false;
    };
    let Some(id) = native_id(window).await else {
        return false;
    };
    tauri::async_runtime::spawn_blocking(move || {
        std::process::Command::new("/usr/bin/timeout")
            .args(["--kill-after=0.2s", "1s"])
            .env_remove("LD_LIBRARY_PATH")
            .env_remove("LD_PRELOAD")
            .arg(executable)
            .arg(action)
            .arg(format!("{id:x}"))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    })
    .await
    .unwrap_or(false)
}

#[cfg(not(target_os = "linux"))]
pub async fn native_action(_window: &WebviewWindow, _action: &'static str) -> bool {
    false
}

pub async fn inspect(window: &WebviewWindow, apply: bool) -> bool {
    native_action(window, if apply { "apply" } else { "check" }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_acknowledgement_never_verifies_and_is_generation_bound() {
        for status in [Status::Unsupported, Status::Lost] {
            let unprotected = State { status, generation: 7 };
            assert!(!unprotected.allows_account(7));
            assert!(unprotected.accept_visible(6).is_none());
            let visible = unprotected.accept_visible(7).expect("acknowledgement of current result");
            assert!(visible.status == Status::Visible);
            assert!(visible.allows_account(8));
            assert!(!visible.allows_account(7));
            assert!(visible.accept_visible(8).is_none());
        }
        for status in [Status::Checking, Status::Verified] {
            assert!(State { status, generation: 7 }.accept_visible(7).is_none());
        }
        assert!(State { status: Status::Verified, generation: 7 }.allows_account(7));
    }
}
