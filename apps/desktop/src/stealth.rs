use std::sync::atomic::{AtomicBool, Ordering};
use tauri::WebviewWindow;

static NON_ACTIVATING_ACTIVE: AtomicBool = AtomicBool::new(false);

pub fn is_non_activating() -> bool {
    NON_ACTIVATING_ACTIVE.load(Ordering::Acquire)
}

pub const MACOS_COLLECTION_BEHAVIOR: usize = (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8);

#[allow(dead_code)]
pub const WS_EX_TRANSPARENT: isize = 0x0000_0020;
pub const WS_EX_TOOLWINDOW: isize = 0x0000_0080;
pub const WS_EX_APPWINDOW: isize = 0x0004_0000;
pub const WS_EX_LAYERED: isize = 0x0008_0000;
pub const WS_EX_NOACTIVATE: isize = 0x0800_0000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StealthConfig {
    pub hide_from_capture: bool,
    pub hide_from_taskbar: bool,
    pub disable_shadow: bool,
    pub non_activating: bool,
    pub neutral_window_title: bool,
}

impl StealthConfig {
    pub fn for_privacy_mode(hide_from_capture: bool) -> Self {
        if hide_from_capture {
            Self {
                hide_from_capture: true,
                hide_from_taskbar: true,
                disable_shadow: true,
                non_activating: false,
                neutral_window_title: true,
            }
        } else {
            Self {
                hide_from_capture: false,
                hide_from_taskbar: false,
                disable_shadow: true,
                non_activating: false,
                neutral_window_title: false,
            }
        }
    }
}

pub fn compute_windows_ex_style(
    current: isize,
    hide_from_taskbar: bool,
    non_activating: bool,
) -> isize {
    let mut style = current;
    if hide_from_taskbar {
        style |= WS_EX_TOOLWINDOW;
        style &= !WS_EX_APPWINDOW;
    } else {
        style &= !WS_EX_TOOLWINDOW;
        style |= WS_EX_APPWINDOW;
    }
    if non_activating {
        style |= WS_EX_NOACTIVATE;
    } else {
        style &= !WS_EX_NOACTIVATE;
    }
    style
}

pub fn apply_window_stealth(window: &WebviewWindow, config: StealthConfig) {
    NON_ACTIVATING_ACTIVE.store(config.non_activating, Ordering::Release);
    let _ = window.set_skip_taskbar(config.hide_from_taskbar);
    let _ = window.set_shadow(!config.disable_shadow);
    let _ = window.set_title(if config.neutral_window_title {
        ""
    } else {
        "Реплика"
    });

    #[cfg(target_os = "linux")]
    linux::apply(window, config);

    #[cfg(target_os = "windows")]
    windows::apply(window, config);

    #[cfg(target_os = "macos")]
    macos::apply(window, config);
}

pub fn set_non_activating(
    window: &WebviewWindow,
    enabled: bool,
    focus_window: bool,
) -> Result<(), String> {
    NON_ACTIVATING_ACTIVE.store(enabled, Ordering::Release);
    #[cfg(target_os = "linux")]
    {
        return linux::set_non_activating(window, enabled, focus_window);
    }

    #[cfg(target_os = "windows")]
    {
        return windows::set_non_activating(window, enabled, focus_window);
    }

    #[cfg(target_os = "macos")]
    {
        return macos::set_non_activating(window, enabled, focus_window);
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        let _ = (window, enabled, focus_window);
        Ok(())
    }
}

#[cfg(target_os = "windows")]
pub fn set_windows_click_through(window: &WebviewWindow, enabled: bool) -> Result<(), String> {
    windows::set_click_through(window, enabled)
}

#[cfg(target_os = "linux")]
mod linux {
    use super::StealthConfig;
    use gtk::prelude::GtkWindowExt;
    use tauri::WebviewWindow;

    pub fn apply(window: &WebviewWindow, config: StealthConfig) {
        let win = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Ok(gtk_window) = win.gtk_window() {
                gtk_window.set_skip_taskbar_hint(config.hide_from_taskbar);
                gtk_window.set_skip_pager_hint(config.hide_from_taskbar);
                gtk_window.set_focus_on_map(!config.non_activating);
                gtk_window.set_accept_focus(!config.non_activating);
            }
        });
    }

    pub fn set_non_activating(
        window: &WebviewWindow,
        enabled: bool,
        focus_window: bool,
    ) -> Result<(), String> {
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(gtk_window) = win.gtk_window() {
                    gtk_window.set_accept_focus(!enabled);
                    gtk_window.set_focus_on_map(!enabled);
                    if !enabled && focus_window {
                        let _ = win.set_focus();
                    }
                }
            })
            .map_err(|error| format!("Не удалось обновить режим фокуса окна: {error}"))
    }
}

#[cfg(target_os = "windows")]
mod windows {
    use super::{compute_windows_ex_style, StealthConfig, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TRANSPARENT};
    use std::ffi::c_void;
    use tauri::WebviewWindow;

    const GWL_EXSTYLE: i32 = -20;
    const DWMWA_NCRENDERING_POLICY: u32 = 2;
    const DWMNCRP_DISABLED: u32 = 1;

    #[cfg(target_pointer_width = "64")]
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongPtrW(hwnd: *mut c_void, index: i32) -> isize;
        fn SetWindowLongPtrW(hwnd: *mut c_void, index: i32, new_long: isize) -> isize;
    }

    #[cfg(target_pointer_width = "32")]
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongW(hwnd: *mut c_void, index: i32) -> i32;
        fn SetWindowLongW(hwnd: *mut c_void, index: i32, new_long: i32) -> i32;
    }

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut c_void,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    #[cfg(target_pointer_width = "64")]
    unsafe fn get_ex_style(hwnd: *mut c_void) -> isize {
        GetWindowLongPtrW(hwnd, GWL_EXSTYLE)
    }

    #[cfg(target_pointer_width = "64")]
    unsafe fn set_ex_style(hwnd: *mut c_void, style: isize) {
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style);
    }

    #[cfg(target_pointer_width = "32")]
    unsafe fn get_ex_style(hwnd: *mut c_void) -> isize {
        GetWindowLongW(hwnd, GWL_EXSTYLE) as isize
    }

    #[cfg(target_pointer_width = "32")]
    unsafe fn set_ex_style(hwnd: *mut c_void, style: isize) {
        SetWindowLongW(hwnd, GWL_EXSTYLE, style as i32);
    }

    pub fn apply(window: &WebviewWindow, config: StealthConfig) {
        let win = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Ok(hwnd) = win.hwnd() {
                let raw = hwnd.0 as *mut c_void;
                if !raw.is_null() {
                    unsafe {
                        let current = get_ex_style(raw);
                        let next = compute_windows_ex_style(
                            current,
                            config.hide_from_taskbar,
                            config.non_activating,
                        );
                        if next != current {
                            set_ex_style(raw, next);
                        }
                        if config.disable_shadow {
                            let policy = DWMNCRP_DISABLED;
                            let _ = DwmSetWindowAttribute(
                                raw,
                                DWMWA_NCRENDERING_POLICY,
                                (&policy as *const u32).cast::<c_void>(),
                                std::mem::size_of::<u32>() as u32,
                            );
                        }
                    }
                }
            }
        });
    }

    pub fn set_non_activating(
        window: &WebviewWindow,
        enabled: bool,
        focus_window: bool,
    ) -> Result<(), String> {
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(hwnd) = win.hwnd() {
                    let raw = hwnd.0 as *mut c_void;
                    if !raw.is_null() {
                        unsafe {
                            let current = get_ex_style(raw);
                            let next = if enabled {
                                current | WS_EX_NOACTIVATE
                            } else {
                                current & !WS_EX_NOACTIVATE
                            };
                            if next != current {
                                set_ex_style(raw, next);
                            }
                        }
                    }
                }
                if !enabled && focus_window {
                    let _ = win.set_focus();
                }
            })
            .map_err(|error| format!("Не удалось обновить режим фокуса окна: {error}"))
    }

    pub fn set_click_through(window: &WebviewWindow, enabled: bool) -> Result<(), String> {
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(hwnd) = win.hwnd() {
                    let raw = hwnd.0 as *mut c_void;
                    if !raw.is_null() {
                        unsafe {
                            let current = get_ex_style(raw);
                            let next = if enabled {
                                current | WS_EX_TRANSPARENT | WS_EX_LAYERED
                            } else {
                                current & !WS_EX_TRANSPARENT
                            };
                            if next != current {
                                set_ex_style(raw, next);
                            }
                        }
                    }
                }
            })
            .map_err(|error| format!("Не удалось обновить режим сквозных кликов: {error}"))
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{StealthConfig, MACOS_COLLECTION_BEHAVIOR};
    use std::ffi::{c_char, c_void};
    use std::sync::OnceLock;
    use tauri::WebviewWindow;

    const NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL: usize = 1 << 7;
    const NS_APPLICATION_ACTIVATION_POLICY_REGULAR: isize = 0;
    const NS_APPLICATION_ACTIVATION_POLICY_ACCESSORY: isize = 1;

    static STEALTH_SUBCLASS: OnceLock<usize> = OnceLock::new();

    #[link(name = "objc")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn objc_lookUpClass(name: *const c_char) -> *mut c_void;
        fn object_getClass(obj: *mut c_void) -> *mut c_void;
        fn object_setClass(obj: *mut c_void, cls: *mut c_void) -> *mut c_void;
        fn objc_allocateClassPair(
            superclass: *mut c_void,
            name: *const c_char,
            extra_bytes: usize,
        ) -> *mut c_void;
        fn objc_registerClassPair(cls: *mut c_void);
        fn class_addMethod(
            cls: *mut c_void,
            name: *const c_void,
            imp: *const c_void,
            types: *const c_char,
        ) -> i8;
        fn sel_registerName(name: *const c_char) -> *const c_void;
        fn objc_msgSend();
    }

    extern "C" fn can_become_key_or_main(_this: *mut c_void, _sel: *const c_void) -> i8 {
        if super::is_non_activating() {
            0
        } else {
            1
        }
    }

    unsafe fn ensure_stealth_subclass(ns_window: *mut c_void) {
        if ns_window.is_null() {
            return;
        }
        let sub_addr = *STEALTH_SUBCLASS.get_or_init(|| {
            let existing = objc_lookUpClass(c"ReplikaStealthWindow".as_ptr());
            if !existing.is_null() {
                return existing as usize;
            }
            let current_cls = object_getClass(ns_window);
            if current_cls.is_null() {
                return 0;
            }
            let sub = objc_allocateClassPair(current_cls, c"ReplikaStealthWindow".as_ptr(), 0);
            if sub.is_null() {
                return 0;
            }
            let imp = can_become_key_or_main as *const c_void;
            let types = c"c@:".as_ptr();
            let _ = class_addMethod(sub, sel_registerName(c"canBecomeKeyWindow".as_ptr()), imp, types);
            let _ = class_addMethod(sub, sel_registerName(c"canBecomeMainWindow".as_ptr()), imp, types);
            objc_registerClassPair(sub);
            sub as usize
        });
        if sub_addr != 0 {
            let sub = sub_addr as *mut c_void;
            if object_getClass(ns_window) != sub {
                let _ = object_setClass(ns_window, sub);
            }
        }
    }

    unsafe fn send_bool(obj: *mut c_void, sel_name: &std::ffi::CStr, value: bool) {
        let sel = sel_registerName(sel_name.as_ptr());
        let send: extern "C" fn(*mut c_void, *const c_void, i8) =
            std::mem::transmute(objc_msgSend as *const c_void);
        send(obj, sel, i8::from(value));
    }

    unsafe fn send_usize(obj: *mut c_void, sel_name: &std::ffi::CStr, value: usize) {
        let sel = sel_registerName(sel_name.as_ptr());
        let send: extern "C" fn(*mut c_void, *const c_void, usize) =
            std::mem::transmute(objc_msgSend as *const c_void);
        send(obj, sel, value);
    }

    unsafe fn get_usize(obj: *mut c_void, sel_name: &std::ffi::CStr) -> usize {
        let sel = sel_registerName(sel_name.as_ptr());
        let send: extern "C" fn(*mut c_void, *const c_void) -> usize =
            std::mem::transmute(objc_msgSend as *const c_void);
        send(obj, sel)
    }

    pub fn apply(window: &WebviewWindow, config: StealthConfig) {
        let win = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Ok(ns_window) = win.ns_window() {
                if !ns_window.is_null() {
                    unsafe {
                        ensure_stealth_subclass(ns_window);
                        send_bool(ns_window, c"setHasShadow:", !config.disable_shadow);
                        send_usize(
                            ns_window,
                            c"setCollectionBehavior:",
                            MACOS_COLLECTION_BEHAVIOR,
                        );
                        send_bool(ns_window, c"setHidesOnDeactivate:", false);

                        let ns_app_cls = objc_getClass(c"NSApplication".as_ptr());
                        if !ns_app_cls.is_null() {
                            let shared_sel = sel_registerName(c"sharedApplication".as_ptr());
                            let get_app: extern "C" fn(*mut c_void, *const c_void) -> *mut c_void =
                                std::mem::transmute(objc_msgSend as *const c_void);
                            let ns_app = get_app(ns_app_cls, shared_sel);
                            if !ns_app.is_null() {
                                let policy = if config.hide_from_taskbar {
                                    NS_APPLICATION_ACTIVATION_POLICY_ACCESSORY
                                } else {
                                    NS_APPLICATION_ACTIVATION_POLICY_REGULAR
                                };
                                let policy_sel = sel_registerName(c"setActivationPolicy:".as_ptr());
                                let set_policy: extern "C" fn(*mut c_void, *const c_void, isize) -> i8 =
                                    std::mem::transmute(objc_msgSend as *const c_void);
                                let _ = set_policy(ns_app, policy_sel, policy);
                            }
                        }
                    }
                }
            }
        });
    }

    unsafe fn is_ns_panel(obj: *mut c_void) -> bool {
        let panel_cls = objc_getClass(c"NSPanel".as_ptr());
        if panel_cls.is_null() {
            return false;
        }
        let sel = sel_registerName(c"isKindOfClass:".as_ptr());
        let send: extern "C" fn(*mut c_void, *const c_void, *mut c_void) -> i8 =
            std::mem::transmute(objc_msgSend as *const c_void);
        send(obj, sel, panel_cls) != 0
    }

    pub fn set_non_activating(
        window: &WebviewWindow,
        enabled: bool,
        focus_window: bool,
    ) -> Result<(), String> {
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(ns_window) = win.ns_window() {
                    if !ns_window.is_null() {
                        unsafe {
                            send_bool(ns_window, c"setHidesOnDeactivate:", false);
                            if is_ns_panel(ns_window) {
                                let current = get_usize(ns_window, c"styleMask");
                                let next = if enabled {
                                    current | NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL
                                } else {
                                    current & !NS_WINDOW_STYLE_MASK_NONACTIVATING_PANEL
                                };
                                if next != current {
                                    send_usize(ns_window, c"setStyleMask:", next);
                                }
                            }
                        }
                    }
                }
                if !enabled && focus_window {
                    let _ = win.set_focus();
                }
            })
            .map_err(|error| format!("Не удалось обновить режим фокуса окна: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stealth_config_for_privacy_mode_matches_expected_defaults() {
        assert_eq!(
            StealthConfig::for_privacy_mode(true),
            StealthConfig {
                hide_from_capture: true,
                hide_from_taskbar: true,
                disable_shadow: true,
                non_activating: false,
                neutral_window_title: true,
            }
        );
        assert_eq!(
            StealthConfig::for_privacy_mode(false),
            StealthConfig {
                hide_from_capture: false,
                hide_from_taskbar: false,
                disable_shadow: true,
                non_activating: false,
                neutral_window_title: false,
            }
        );
    }

    #[test]
    fn compute_windows_ex_style_toggles_taskbar_and_noactivate_preserving_other_bits() {
        let base = WS_EX_LAYERED | WS_EX_APPWINDOW;
        let hidden = compute_windows_ex_style(base, true, false);
        assert_ne!(hidden & WS_EX_LAYERED, 0);
        assert_ne!(hidden & WS_EX_TOOLWINDOW, 0);
        assert_eq!(hidden & WS_EX_APPWINDOW, 0);
        assert_eq!(hidden & WS_EX_NOACTIVATE, 0);

        let hidden_noact = compute_windows_ex_style(hidden, true, true);
        assert_ne!(hidden_noact & WS_EX_LAYERED, 0);
        assert_ne!(hidden_noact & WS_EX_TOOLWINDOW, 0);
        assert_eq!(hidden_noact & WS_EX_APPWINDOW, 0);
        assert_ne!(hidden_noact & WS_EX_NOACTIVATE, 0);

        let visible = compute_windows_ex_style(hidden_noact, false, false);
        assert_ne!(visible & WS_EX_LAYERED, 0);
        assert_eq!(visible & WS_EX_TOOLWINDOW, 0);
        assert_ne!(visible & WS_EX_APPWINDOW, 0);
        assert_eq!(visible & WS_EX_NOACTIVATE, 0);
    }

    #[test]
    fn macos_collection_behavior_combines_required_flags() {
        assert_eq!(
            MACOS_COLLECTION_BEHAVIOR,
            (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8)
        );
    }
}
