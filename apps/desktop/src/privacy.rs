use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::WebviewWindow;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredPrivacyPreference {
    hide_from_capture: bool,
}

fn preference_path() -> Option<PathBuf> {
    let base = if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("USERPROFILE")
                    .filter(|value| !value.is_empty())
                    .map(|home| PathBuf::from(home).join("AppData").join("Roaming"))
            })?
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .filter(|value| !value.is_empty())
                    .map(|home| PathBuf::from(home).join(".config"))
            })?
    };
    Some(base.join("replika").join("privacy-mode.json"))
}

pub fn load_hide_from_capture() -> bool {
    let Some(path) = preference_path() else {
        return true;
    };
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<StoredPrivacyPreference>(&raw).ok())
        .map(|pref| pref.hide_from_capture)
        .unwrap_or(true)
}

pub fn save_hide_from_capture(hide_from_capture: bool) -> Result<(), String> {
    let path = preference_path().ok_or_else(|| "Не удалось определить каталог настроек.".to_string())?;
    let parent = path.parent().ok_or_else(|| "Неверный путь к файлу настроек.".to_string())?;
    std::fs::create_dir_all(parent).map_err(|_| "Не удалось создать каталог настроек.".to_string())?;
    let payload = serde_json::to_vec(&StoredPrivacyPreference { hide_from_capture })
        .map_err(|_| "Не удалось сохранить настройку сокрытия.".to_string())?;
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    std::fs::write(&tmp, &payload).map_err(|_| "Не удалось записать настройку сокрытия.".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &path).map_err(|_| {
        let _ = std::fs::remove_file(&tmp);
        "Не удалось сохранить настройку сокрытия.".to_string()
    })?;
    Ok(())
}

pub fn is_linux_wayland() -> bool {
    cfg!(target_os = "linux") && std::env::var("XDG_SESSION_TYPE").as_deref() == Ok("wayland")
}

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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

impl State {
    pub fn allows_account(self, generation: u64) -> bool {
        self.generation == generation && matches!(self.status, Status::Verified | Status::Visible)
    }

    pub fn accept_visible(self, generation: u64) -> Option<Self> {
        (self.generation == generation && matches!(self.status, Status::Unsupported | Status::Lost))
            .then(|| Self {
                status: Status::Visible,
                generation: self.generation + 1,
                reason: None,
            })
    }
}

#[cfg(target_os = "linux")]
static CACHED_NATIVE_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[cfg(target_os = "linux")]
async fn native_id(window: &WebviewWindow) -> Option<u64> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use std::sync::atomic::Ordering;

    if std::env::var("XDG_SESSION_TYPE").as_deref() != Ok("x11") {
        return None;
    }
    let cached = CACHED_NATIVE_ID.load(Ordering::Relaxed);
    if cached != 0 {
        return Some(cached);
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
    let id = receive.recv().await.flatten().filter(|&value| value != 0);
    if let Some(value) = id {
        CACHED_NATIVE_ID.store(value, Ordering::Relaxed);
    }
    id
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

#[cfg(target_os = "windows")]
pub async fn native_action(window: &WebviewWindow, action: &'static str) -> bool {
    use std::ffi::c_void;

    const WDA_EXCLUDEFROMCAPTURE: u32 = 0x0000_0011;

    #[link(name = "user32")]
    extern "system" {
        fn SetWindowDisplayAffinity(hwnd: *mut c_void, dw_affinity: u32) -> i32;
        fn GetWindowDisplayAffinity(hwnd: *mut c_void, pdw_affinity: *mut u32) -> i32;
    }

    if !matches!(action, "apply" | "check") {
        return false;
    }

    let (send, mut receive) = tauri::async_runtime::channel(1);
    let native = window.clone();
    if window
        .run_on_main_thread(move || {
            let ok = native
                .hwnd()
                .ok()
                .map(|hwnd| hwnd.0 as *mut c_void)
                .filter(|raw| !raw.is_null())
                .is_some_and(|raw| unsafe {
                    if action == "apply" {
                        let _ = SetWindowDisplayAffinity(raw, WDA_EXCLUDEFROMCAPTURE);
                    }
                    let mut affinity: u32 = 0;
                    GetWindowDisplayAffinity(raw, &mut affinity) != 0
                        && affinity == WDA_EXCLUDEFROMCAPTURE
                });
            let _ = send.try_send(ok);
        })
        .is_err()
    {
        return false;
    }
    receive.recv().await.unwrap_or(false)
}

#[cfg(target_os = "macos")]
pub async fn native_action(window: &WebviewWindow, action: &'static str) -> bool {
    use std::ffi::{c_char, c_void};

    const NS_WINDOW_SHARING_NONE: usize = 0;

    #[link(name = "objc")]
    extern "C" {
        fn sel_registerName(name: *const c_char) -> *const c_void;
        fn objc_msgSend();
    }

    if !matches!(action, "apply" | "check") {
        return false;
    }

    let (send, mut receive) = tauri::async_runtime::channel(1);
    let native = window.clone();
    if window
        .run_on_main_thread(move || {
            let ok = native
                .ns_window()
                .ok()
                .filter(|ns_window| !ns_window.is_null())
                .is_some_and(|ns_window| unsafe {
                    if action == "apply" {
                        let set_sel = sel_registerName(c"setSharingType:".as_ptr());
                        let set_fn: extern "C" fn(*mut c_void, *const c_void, usize) =
                            std::mem::transmute(objc_msgSend as *const c_void);
                        set_fn(ns_window, set_sel, NS_WINDOW_SHARING_NONE);
                    }
                    let get_sel = sel_registerName(c"sharingType".as_ptr());
                    let get_fn: extern "C" fn(*mut c_void, *const c_void) -> usize =
                        std::mem::transmute(objc_msgSend as *const c_void);
                    get_fn(ns_window, get_sel) == NS_WINDOW_SHARING_NONE
                });
            let _ = send.try_send(ok);
        })
        .is_err()
    {
        return false;
    }
    receive.recv().await.unwrap_or(false)
}

#[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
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
            let unprotected = State { status, generation: 7, reason: None };
            assert!(!unprotected.allows_account(7));
            assert!(unprotected.accept_visible(6).is_none());
            let visible = unprotected.accept_visible(7).expect("acknowledgement of current result");
            assert!(visible.status == Status::Visible);
            assert!(visible.allows_account(8));
            assert!(!visible.allows_account(7));
            assert!(visible.accept_visible(8).is_none());
        }
        for status in [Status::Checking, Status::Verified] {
            assert!(State { status, generation: 7, reason: None }.accept_visible(7).is_none());
        }
        assert!(State { status: Status::Verified, generation: 7, reason: None }.allows_account(7));
    }
}
