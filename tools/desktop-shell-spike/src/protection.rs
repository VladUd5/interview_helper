use tauri::WebviewWindow;

#[cfg(target_os = "linux")]
pub async fn probe(window: WebviewWindow, apply: bool) -> Result<bool, String> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};

    if std::env::var("XDG_SESSION_TYPE").as_deref() != Ok("x11") {
        return Ok(false);
    }
    let (send, mut receive) = tauri::async_runtime::channel(1);
    let native = window.clone();
    window
        .run_on_main_thread(move || {
            let xid = native
                .window_handle()
                .ok()
                .and_then(|handle| match handle.as_raw() {
                    RawWindowHandle::Xlib(handle) => Some(handle.window as u64),
                    RawWindowHandle::Xcb(handle) => Some(u64::from(handle.window.get())),
                    _ => None,
                });
            let _ = send.try_send(xid.filter(|&id| id != 0));
        })
        .map_err(|error| error.to_string())?;

    let Some(Some(id)) = receive.recv().await else {
        if apply {
            eprintln!("D00: no native X11 handle");
        }
        return Ok(false);
    };
    tauri::async_runtime::spawn_blocking(move || match query_x11(&format!("0x{id:x}"), apply) {
        Ok(()) => true,
        Err(reason) => {
            if apply {
                eprintln!("D00: exclusion for 0x{id:x} unavailable: {reason}");
            }
            false
        }
    })
    .await
    .map_err(|error| error.to_string())
}

#[cfg(target_os = "linux")]
fn query_x11(xid: &str, apply: bool) -> Result<(), &'static str> {
    let Some(status) = command("display-affinity", &["status"]) else {
        return Err("status command failed");
    };
    if !status.lines().any(|line| line == "сервер: да")
        || !status.lines().any(|line| line == "композитор: да")
    {
        return Err("server/compositor support not reported");
    }

    let Some(properties) = command("xprop", &["-id", xid, "WM_STATE", "_NET_WM_WINDOW_TYPE"])
    else {
        return Err("cannot inspect X11 properties");
    };
    if !properties.contains("WM_STATE(WM_STATE):")
        || properties.contains("_NET_WM_WINDOW_TYPE_DESKTOP")
        || properties.contains("_NET_WM_WINDOW_TYPE_DOCK")
    {
        return Err("not a managed application window");
    }

    let Some(attributes) = command("xwininfo", &["-id", xid]) else {
        return Err("cannot inspect X11 mapping");
    };
    if !attributes.contains("Map State: IsViewable") {
        return Err("window is not viewable");
    }

    let expected = format!("{xid} exclude");
    let current = command("display-affinity", &["get", "--id", xid]);
    if current.as_deref() == Some(expected.as_str()) {
        return Ok(());
    }
    if !apply
        || !current.is_some_and(|value| {
            value == format!("{xid} none") || value == format!("{xid} monitor")
        })
    {
        return Err("exclusion is absent or the XID was rejected");
    }
    if command("display-affinity", &["set", "exclude", "--id", xid]).as_deref()
        != Some(expected.as_str())
    {
        return Err("exclude command did not confirm the change");
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn command(program: &str, args: &[&str]) -> Option<String> {
    let output = std::process::Command::new("timeout")
        .args(["--kill-after=0.2s", "1s", program])
        .args(args)
        .env("LC_ALL", "C")
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

#[cfg(not(target_os = "linux"))]
pub async fn probe(_window: WebviewWindow, _apply: bool) -> Result<bool, String> {
    Ok(false)
}
