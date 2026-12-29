use super::{FrameSink, PixelFormat};
use crate::sidecar::Failure;

/// Checks whether a live PipeWire daemon socket (`$XDG_RUNTIME_DIR/pipewire-0`)
/// is reachable on the current Linux host.
pub fn is_pipewire_available() -> bool {
    #[cfg(target_os = "linux")]
    {
        use std::{os::unix::net::UnixStream, path::PathBuf};

        let socket_name = std::env::var("PIPEWIRE_REMOTE")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "pipewire-0".into());

        let runtime_dir = std::env::var_os("XDG_RUNTIME_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                // SAFETY: `geteuid` is always safe to call and has no preconditions.
                let uid = unsafe { libc::geteuid() };
                PathBuf::from(format!("/run/user/{uid}"))
            });

        let socket_path = runtime_dir.join(socket_name);
        if !socket_path.exists() {
            return false;
        }
        UnixStream::connect(&socket_path).is_ok()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Future PipeWire SPA video source node (`SPA_VIDEO_FORMAT_NV12`) sink contract.
///
/// Implementing `FrameSink` here keeps `camera::Host` backend-agnostic so a native
/// PipeWire video node (via `libpipewire-0.3` / `pw_stream`) can be enabled behind
/// a runtime flag without restructuring frame scheduling or pixel conversion.
#[allow(dead_code)]
pub struct PipeWireSink {
    node_name: String,
    width: u32,
    height: u32,
    fps: u32,
}

#[allow(dead_code)]
impl PipeWireSink {
    pub fn open(width: u32, height: u32, fps: u32) -> Result<Self, Failure> {
        let _ = (width, height, fps);
        Err(Failure::new(
            "vcam-pipewire-unavailable",
            "Прямой PipeWire-вывод виртуальной камеры ещё не активирован; используйте v4l2loopback.",
        ))
    }
}

impl FrameSink for PipeWireSink {
    fn write_frame(&mut self, _bytes: &[u8]) -> Result<(), String> {
        Err("PipeWire SPA video sink не активен.".into())
    }

    fn format(&self) -> PixelFormat {
        PixelFormat::Nv12
    }

    fn width(&self) -> u32 {
        self.width
    }

    fn height(&self) -> u32 {
        self.height
    }

    fn device_path(&self) -> &str {
        &self.node_name
    }
}
