use crate::{privacy, sidecar::Failure};
use serde::Serialize;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, WebviewWindow};

pub const MODE_SHORTCUT: &str = "Super+F8";
pub const CLICK_THROUGH_SHORTCUT: &str = "Ctrl+Shift+X";

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub click_through: bool,
    pub click_through_available: bool,
    pub mode_shortcut: &'static str,
    pub click_through_shortcut: &'static str,
    pub mode_shortcut_registered: bool,
    pub click_through_shortcut_registered: bool,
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
                mode_shortcut_registered: false,
                click_through_shortcut_registered: false,
                hotkey_privacy: "unsupported",
                // XGrabKey diverts the registered final key's normal delivery only.
                // It does not hide preceding modifiers, XI2 Raw events or system input.
                reason: "SDK display-affinity не скрывает клавиши. Зарегистрированное сочетание перехватывает обычную доставку завершающей клавиши, но не RAW-ввод и не модификаторы.",
                click_through_reason: Some("Проверяется доступность X11 и сочетания возврата."),
            })),
            serial: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn state(&self) -> State {
        *self.state.lock().expect("input lock")
    }

    pub fn registered(&self, mode: bool, click_through: bool) {
        let mut state = self.state.lock().expect("input lock");
        state.mode_shortcut_registered = mode;
        state.click_through_shortcut_registered = click_through;
    }

    fn publish(&self, window: &WebviewWindow) -> State {
        let state = self.state();
        let _ = window.emit("input-state", state);
        state
    }

    pub async fn inspect(&self, window: &WebviewWindow) {
        let _single = self.serial.lock().await;
        let native = privacy::native_action(window, "input-check").await;
        let mut state = self.state.lock().expect("input lock");
        state.click_through_available = native && state.click_through_shortcut_registered;
        state.click_through_reason = if !state.click_through_shortcut_registered {
            Some("Сочетание возврата занято или недоступно. Сквозные клики отключены.")
        } else if !native {
            Some("Сквозные клики доступны только для управляемого окна Linux X11 с X Shape 1.1.")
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
            return Err(Failure::new(
                "input-unavailable",
                &format!("Сквозные клики недоступны. Нужны X11 и свободное сочетание {CLICK_THROUGH_SHORTCUT}."),
            ));
        }
        if enabled == before.click_through {
            return Ok(before);
        }
        if !privacy::native_action(window, if enabled { "input-on" } else { "input-off" }).await {
            // The helper also rolls back a failed enable; retry after a timeout/crash.
            let restored = enabled && privacy::native_action(window, "input-off").await;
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
