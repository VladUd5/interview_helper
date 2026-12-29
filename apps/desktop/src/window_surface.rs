use tauri::{Manager, Runtime, WebviewWindow, WebviewWindowBuilder};

/// Cross-platform window surface, native compositor opacity, and renderer configuration.
///
/// Centralizes OS-specific transparency quirks so Linux (GTK3 / WebKitGTK),
/// macOS (NSWindow / WKWebView), and Windows (DWM / WebView2) all render clean,
/// ghost-free transparent windows at native compositor frame rates:
/// - Inside `.shell`, the web UI renders opaque surfaces so WebKitGTK/WebView2
///   backing stores never accumulate stale alpha ghost frames across tab switches
///   or closed dialogs.
/// - Window-level translucency is driven natively by the OS compositor:
///   - Linux: `gtk_widget_set_opacity` (`_NET_WM_WINDOW_OPACITY` on X11, native alpha on Wayland)
///   - Windows: `WS_EX_LAYERED` + `SetLayeredWindowAttributes(..., LWA_ALPHA)` (compatible with `WDA_EXCLUDEFROMCAPTURE`)
///   - macOS: `NSWindow.setAlphaValue:` (compatible with `NSWindow.sharingType = .none`)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SurfacePolicy {
    pub transparent: bool,
    pub clear_rgba: (u8, u8, u8, u8),
    pub min_opacity_percent: u8,
    pub disable_linux_dmabuf_by_default: bool,
    pub clear_webkit_dirty_rect_on_draw: bool,
}

pub const DEFAULT_POLICY: SurfacePolicy = SurfacePolicy {
    transparent: true,
    clear_rgba: (0, 0, 0, 0),
    min_opacity_percent: 20,
    disable_linux_dmabuf_by_default: true,
    clear_webkit_dirty_rect_on_draw: true,
};

/// Convert a 0..=100 UI visibility slider percentage into a safe native OS
/// window opacity in `0.20..=1.00` so the window stays visible and clickable.
pub fn opacity_from_percent(percent: u8) -> f64 {
    f64::from(percent.clamp(DEFAULT_POLICY.min_opacity_percent, 100)) / 100.0
}

/// Prepare process-wide graphics/renderer environment variables before Tauri
/// initializes the platform windowing/WebView runtime.
pub fn prepare_renderer_env() {
    #[cfg(target_os = "linux")]
    {
        if DEFAULT_POLICY.disable_linux_dmabuf_by_default
            && should_apply_env_default(std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER"))
        {
            // WebKitGTK 2.42-2.46 on Linux X11/Wayland with transparent windows and
            // hybrid Intel/NVIDIA GPUs can flicker or mismanage DMA-BUF alpha buffers.
            // Respect explicit user overrides.
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
    }
}

fn should_apply_env_default(current: Option<std::ffi::OsString>) -> bool {
    match current {
        None => true,
        Some(value) => value.is_empty(),
    }
}

/// Apply cross-platform frameless transparent window configuration to a
/// Tauri `WebviewWindowBuilder`.
pub fn configure_builder<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    let (r, g, b, a) = DEFAULT_POLICY.clear_rgba;
    builder
        .decorations(false)
        .transparent(DEFAULT_POLICY.transparent)
        .background_color(tauri::window::Color(r, g, b, a))
}

/// Attach platform-specific post-creation fixes to keep transparent windows
/// clean (crisp rounded corners, zero ghosting/trails).
pub fn attach_surface_fixes(window: &WebviewWindow) {
    #[cfg(target_os = "linux")]
    linux::attach(window);

    #[cfg(target_os = "macos")]
    macos::attach(window);

    #[cfg(target_os = "windows")]
    windows::attach(window);
}

/// Apply native OS compositor opacity to the window (safe to call from any thread).
pub fn set_window_opacity(window: &WebviewWindow, percent: u8) -> Result<f64, String> {
    let alpha = opacity_from_percent(percent);
    #[cfg(target_os = "linux")]
    {
        linux::set_opacity(window, alpha)?;
    }
    #[cfg(target_os = "macos")]
    {
        macos::set_opacity(window, alpha)?;
    }
    #[cfg(target_os = "windows")]
    {
        windows::set_opacity(window, alpha)?;
    }
    Ok(alpha)
}

#[cfg(target_os = "linux")]
mod linux {
    use super::DEFAULT_POLICY;
    use gtk::prelude::WidgetExt;
    use tauri::WebviewWindow;
    use webkit2gtk::WebViewExt;

    pub fn attach(window: &WebviewWindow) {
        if let Ok(gtk_window) = window.gtk_window() {
            gtk_window.set_app_paintable(true);
            if !gtk_window.is_realized() {
                if let Some(screen) = WidgetExt::screen(&gtk_window) {
                    if let Some(visual) = screen.rgba_visual() {
                        gtk_window.set_visual(Some(&visual));
                    }
                }
            }
        }

        if !DEFAULT_POLICY.clear_webkit_dirty_rect_on_draw {
            return;
        }

        let _ = window.with_webview(|webview| {
            let view = webview.inner();
            view.set_background_color(&gtk::gdk::RGBA::new(0.0, 0.0, 0.0, 0.0));
            view.connect_draw(|_widget, cr| {
                if cr.save().is_ok() {
                    cr.set_operator(gtk::cairo::Operator::Source);
                    cr.set_source_rgba(0.0, 0.0, 0.0, 0.0);
                    let _ = cr.paint();
                    let _ = cr.restore();
                }
                gtk::glib::Propagation::Proceed
            });
        });
    }

    pub fn set_opacity(window: &WebviewWindow, alpha: f64) -> Result<(), String> {
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(gtk_window) = win.gtk_window() {
                    gtk_window.set_opacity(alpha);
                    if let Some(gdk_window) = gtk_window.window() {
                        gdk_window.set_opacity(alpha);
                    }
                }
            })
            .map_err(|error| format!("Failed to update GTK window opacity: {error}"))
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::DEFAULT_POLICY;
    use std::ffi::{c_char, c_void};
    use tauri::WebviewWindow;

    #[link(name = "objc")]
    extern "C" {
        fn sel_registerName(name: *const c_char) -> *const c_void;
        fn objc_msgSend();
    }

    pub fn attach(window: &WebviewWindow) {
        let (r, g, b, a) = DEFAULT_POLICY.clear_rgba;
        let _ = window.set_background_color(Some(tauri::window::Color(r, g, b, a)));
    }

    pub fn set_opacity(window: &WebviewWindow, alpha: f64) -> Result<(), String> {
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(ns_window) = win.ns_window() {
                    if !ns_window.is_null() {
                        unsafe {
                            let sel = sel_registerName(c"setAlphaValue:".as_ptr());
                            let send: extern "C" fn(*mut c_void, *const c_void, f64) =
                                std::mem::transmute(objc_msgSend as *const c_void);
                            send(ns_window, sel, alpha);
                        }
                    }
                }
            })
            .map_err(|error| format!("Failed to update NSWindow opacity: {error}"))
    }
}

#[cfg(target_os = "windows")]
mod windows {
    use super::DEFAULT_POLICY;
    use std::ffi::c_void;
    use tauri::WebviewWindow;

    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_LAYERED: isize = 0x0008_0000;
    const LWA_ALPHA: u32 = 0x0000_0002;

    #[cfg(target_pointer_width = "64")]
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongPtrW(hwnd: *mut c_void, index: i32) -> isize;
        fn SetWindowLongPtrW(hwnd: *mut c_void, index: i32, new_long: isize) -> isize;
        fn SetLayeredWindowAttributes(hwnd: *mut c_void, cr_key: u32, alpha: u8, flags: u32) -> i32;
    }

    #[cfg(target_pointer_width = "32")]
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongW(hwnd: *mut c_void, index: i32) -> i32;
        fn SetWindowLongW(hwnd: *mut c_void, index: i32, new_long: i32) -> i32;
        fn SetLayeredWindowAttributes(hwnd: *mut c_void, cr_key: u32, alpha: u8, flags: u32) -> i32;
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

    pub fn attach(window: &WebviewWindow) {
        let (r, g, b, a) = DEFAULT_POLICY.clear_rgba;
        let _ = window.set_background_color(Some(tauri::window::Color(r, g, b, a)));
    }

    pub fn set_opacity(window: &WebviewWindow, alpha: f64) -> Result<(), String> {
        let byte_alpha = (alpha.clamp(0.0, 1.0) * 255.0).round() as u8;
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(hwnd) = win.hwnd() {
                    let raw = hwnd.0 as *mut c_void;
                    if !raw.is_null() {
                        unsafe {
                            let style = get_ex_style(raw);
                            if (style & WS_EX_LAYERED) == 0 {
                                set_ex_style(raw, style | WS_EX_LAYERED);
                            }
                            SetLayeredWindowAttributes(raw, 0, byte_alpha, LWA_ALPHA);
                        }
                    }
                }
            })
            .map_err(|error| format!("Failed to update Win32 window opacity: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[test]
    fn env_default_applies_only_when_unset_or_empty() {
        assert!(should_apply_env_default(None));
        assert!(should_apply_env_default(Some(OsString::from(""))));
        assert!(!should_apply_env_default(Some(OsString::from("0"))));
        assert!(!should_apply_env_default(Some(OsString::from("1"))));
    }

    #[test]
    fn default_surface_policy_enables_transparent_clear_color() {
        assert!(DEFAULT_POLICY.transparent);
        assert_eq!(DEFAULT_POLICY.clear_rgba, (0, 0, 0, 0));
        assert!(DEFAULT_POLICY.clear_webkit_dirty_rect_on_draw);
    }

    #[test]
    fn opacity_percent_clamps_to_safe_visible_range() {
        assert!((opacity_from_percent(0) - 0.20).abs() < 1e-9);
        assert!((opacity_from_percent(15) - 0.20).abs() < 1e-9);
        assert!((opacity_from_percent(70) - 0.70).abs() < 1e-9);
        assert!((opacity_from_percent(100) - 1.00).abs() < 1e-9);
        assert!((opacity_from_percent(250) - 1.00).abs() < 1e-9);
    }
}
