use crate::{privacy, sidecar::Failure};
use serde::Serialize;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, WebviewWindow};

pub const MODE_SHORTCUT: &str = "Super+F8";
pub const CLICK_THROUGH_SHORTCUT: &str = "Ctrl+Shift+X";
pub const BOSS_KEY_SHORTCUT: &str = "Ctrl+Shift+H";

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub click_through: bool,
    pub click_through_available: bool,
    pub mode_shortcut: &'static str,
    pub click_through_shortcut: &'static str,
    pub boss_key_shortcut: &'static str,
    pub mode_shortcut_registered: bool,
    pub click_through_shortcut_registered: bool,
    pub boss_key_registered: bool,
    pub hotkey_privacy: &'static str,
    pub reason: &'static str,
    pub click_through_reason: Option<&'static str>,
}

#[derive(Clone)]
pub struct Host {
    state: Arc<Mutex<State>>,
    serial: Arc<tokio::sync::Mutex<()>>,
}

impl Host {
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(State {
                click_through: false,
                click_through_available: false,
                mode_shortcut: MODE_SHORTCUT,
                click_through_shortcut: CLICK_THROUGH_SHORTCUT,
                boss_key_shortcut: BOSS_KEY_SHORTCUT,
                mode_shortcut_registered: false,
                click_through_shortcut_registered: false,
                boss_key_registered: false,
                hotkey_privacy: "unsupported",
                // XGrabKey diverts the registered final key's normal delivery only.
                // It does not hide preceding modifiers, XI2 Raw events or system input.
                reason: "SDK display-affinity не скрывает клавиши. Зарегистрированное сочетание перехватывает обычную доставку завершающей клавиши, но не RAW-ввод и не модификаторы.",
                click_through_reason: Some("Проверяется доступность сквозных кликов и сочетания возврата."),
            })),
            serial: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn state(&self) -> State {
        *self.state.lock().expect("input lock")
    }

    pub fn registered(&self, mode: bool, click_through: bool, boss_key: bool) {
        let mut state = self.state.lock().expect("input lock");
        state.mode_shortcut_registered = mode;
        state.click_through_shortcut_registered = click_through;
        state.boss_key_registered = boss_key;
    }

    fn publish(&self, window: &WebviewWindow) -> State {
        let state = self.state();
        let _ = window.emit("input-state", state);
        state
    }

    pub async fn inspect(&self, window: &WebviewWindow) {
        let _single = self.serial.lock().await;
        let native = if cfg!(target_os = "linux") {
            privacy::native_action(window, "input-check").await
        } else {
            cfg!(any(target_os = "windows", target_os = "macos"))
        };
        let mut state = self.state.lock().expect("input lock");
        state.click_through_available = native && state.click_through_shortcut_registered;
        state.click_through_reason = if cfg!(target_os = "linux") && privacy::is_linux_wayland() {
            Some("Сессия Wayland не поддерживает сквозные клики. Переключитесь на X11 / Xorg на экране входа.")
        } else if !state.click_through_shortcut_registered {
            Some("Сочетание возврата занято или недоступно. Сквозные клики отключены.")
        } else if !native {
            if cfg!(target_os = "linux") {
                Some("Сквозные клики доступны только для управляемого окна Linux X11 с X Shape 1.1.")
            } else {
                Some("Сквозные клики недоступны для текущего окна.")
            }
        } else {
            None
        };
        drop(state);
        self.publish(window);
    }

    pub async fn set(
        &self,
        window: &WebviewWindow,
        enabled: Option<bool>,
    ) -> Result<State, Failure> {
        let _single = self.serial.lock().await;
        let before = self.state();
        let enabled = enabled.unwrap_or(!before.click_through);
        if enabled && !before.click_through_available {
            let reason = if cfg!(target_os = "linux") {
                format!("Сквозные клики недоступны. Нужны X11 и свободное сочетание {CLICK_THROUGH_SHORTCUT}.")
            } else {
                format!("Сквозные клики недоступны. Необходимо свободное сочетание {CLICK_THROUGH_SHORTCUT}.")
            };
            return Err(Failure::new("input-unavailable", &reason));
        }
        if enabled == before.click_through {
            return Ok(before);
        }
        if !apply_click_through(window, enabled).await {
            // Roll back a failed enable so the window does not stay stuck click-through.
            let restored = enabled && rollback_click_through(window).await;
            {
                let mut state = self.state.lock().expect("input lock");
                if enabled {
                    // If rollback is uncertain, keep recovery aimed at OFF.
                    state.click_through = !restored;
                }
                state.click_through_available = false;
                state.click_through_reason =
                    Some("Не удалось применить режим окна. Повторите проверку.");
            }
            self.publish(window);
            return Err(Failure::new(
                "input-unavailable",
                &format!("Не удалось изменить режим кликов. Для возврата нажмите {CLICK_THROUGH_SHORTCUT}."),
            ));
        }
        self.state.lock().expect("input lock").click_through = enabled;
        if !enabled {
            // Only the explicit recovery action returns focus; enabling never steals it.
            let _ = window.set_focus();
        }
        Ok(self.publish(window))
    }
}

async fn apply_click_through(window: &WebviewWindow, enabled: bool) -> bool {
    #[cfg(target_os = "linux")]
    {
        return privacy::native_action(window, if enabled { "input-on" } else { "input-off" }).await;
    }

    #[cfg(target_os = "windows")]
    {
        if window.set_ignore_cursor_events(enabled).is_err() {
            return false;
        }
        if crate::stealth::set_windows_click_through(window, enabled).is_err() {
            let _ = window.set_ignore_cursor_events(!enabled);
            return false;
        }
        return true;
    }

    #[cfg(target_os = "macos")]
    {
        return window.set_ignore_cursor_events(enabled).is_ok();
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        let _ = (window, enabled);
        false
    }
}

async fn rollback_click_through(window: &WebviewWindow) -> bool {
    #[cfg(target_os = "linux")]
    {
        return privacy::native_action(window, "input-off").await;
    }

    #[cfg(target_os = "windows")]
    {
        return window.set_ignore_cursor_events(false).is_ok()
            && crate::stealth::set_windows_click_through(window, false).is_ok();
    }

    #[cfg(target_os = "macos")]
    {
        return window.set_ignore_cursor_events(false).is_ok();
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        let _ = window;
        false
    }
}
