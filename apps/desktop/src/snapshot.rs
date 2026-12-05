use std::{
    io::Read,
    process::{Child, ChildStdout},
    sync::{Arc, Mutex},
};
use tauri::WebviewWindow;

use crate::sidecar::Failure;

const MAX_BYTES: usize = 5 * 1024 * 1024;
const PNG_HEADER: &[u8] = b"\x89PNG\r\n\x1a\n";
pub const LIFETIME: std::time::Duration = std::time::Duration::from_secs(90);
pub type Selection = Arc<Mutex<Child>>;

#[cfg(target_os = "linux")]
pub fn start(window: &WebviewWindow, as_attachment: bool) -> Result<(Selection, ChildStdout), Failure> {
    use std::process::{Command, Stdio};
    use tauri::{path::BaseDirectory, Manager};
    let path = window
        .path()
        .resolve("platform/replika-snapshot", BaseDirectory::Resource)
        .map_err(|_| unavailable())?;
    let mut command = Command::new(path);
    if as_attachment {
        command.arg("--attachment");
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| unavailable())?;
    let output = child.stdout.take().expect("piped snapshot output");
    Ok((Arc::new(Mutex::new(child)), output))
}

#[cfg(not(target_os = "linux"))]
pub fn start(_window: &WebviewWindow, _as_attachment: bool) -> Result<(Selection, ChildStdout), Failure> {
    Err(unavailable())
}

pub fn finish(selection: &Selection, output: ChildStdout) -> Result<Vec<u8>, Failure> {
    let mut bytes = Vec::new();
    let received = output
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .is_ok();
    if !received || bytes.len() > MAX_BYTES {
        cancel(selection);
        return Err(unavailable());
    }
    let status = selection
        .lock()
        .expect("snapshot child")
        .wait()
        .map_err(|_| unavailable())?;
    if status.code() == Some(2) {
        return Err(Failure::new("capture-cancelled", "Снимок отменён."));
    }
    if !status.success() || !bytes.starts_with(PNG_HEADER) {
        return Err(unavailable());
    }
    Ok(bytes)
}

pub fn cancel(selection: &Selection) {
    let mut child = selection.lock().expect("snapshot child");
    let _ = child.kill();
    let _ = child.wait();
}

fn unavailable() -> Failure {
    Failure::new("capture-unavailable", "Не удалось сделать снимок.")
}
