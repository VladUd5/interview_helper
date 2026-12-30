//! Universal OBS Virtual Camera compatibility bridge (Linux / Windows / macOS).
//!
//! When Replika's dedicated virtual camera driver is not installed yet, Replika
//! can detect an existing OBS Virtual Camera installation on the system and stream
//! frames through it as a zero-install fallback:
//! - Linux: OBS Virtual Camera uses a `v4l2loopback` device (`OBS Virtual Camera`).
//! - Windows: OBS Virtual Camera registers DirectShow CLSIDs and reads from the
//!   `OBSVirtualCamVideo` shared memory ring queue (`NV12`).
//! - macOS: OBS 28+ installs `com.obsproject.obs-studio.mac-camera-extension`
//!   (`CMIOExtension`) or legacy `obs-mac-virtualcam.plugin` (DAL).

use super::CameraDevice;

#[allow(dead_code)]
pub const OBS_WIN_SHM_NAME: &str = "OBSVirtualCamVideo";
#[allow(dead_code)]
pub const OBS_WIN_CLSIDS: &[&str] = &[
    r"HKCR\CLSID\{A3FCE0F5-3493-419F-958A-ABA1250EC20B}",
    r"HKCR\CLSID\{27B05C2D-93DC-474A-A5DA-9BBA34CB2A9C}",
];
#[allow(dead_code)]
pub const OBS_MAC_EXTENSION_BUNDLE_ID: &str = "com.obsproject.obs-studio.mac-camera-extension";
#[allow(dead_code)]
pub const OBS_MAC_DAL_PLUGIN_PATH: &str =
    "/Library/CoreMediaIO/Plug-Ins/DAL/obs-mac-virtualcam.plugin";

/// Header layout of OBS Windows `shared-memory-queue` (`video_queue_create` in obs-win-virtualcam).
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ObsQueueHeader {
    pub write_idx: u32,
    pub read_idx: u32,
    pub state: u32,
    pub offsets: [u32; 3],
    pub type_: u32,
    pub cx: u32,
    pub cy: u32,
    pub interval: u64,
    pub reserved: [u32; 8],
}

#[allow(dead_code)]
pub const OBS_QUEUE_STATE_STARTING: u32 = 1;
pub const OBS_QUEUE_STATE_READY: u32 = 2;
#[allow(dead_code)]
pub const OBS_QUEUE_STATE_STOPPING: u32 = 3;

impl ObsQueueHeader {
    pub fn new(width: u32, height: u32, fps: u32, frame_bytes: u32) -> Self {
        let hdr_size = std::mem::size_of::<Self>() as u32;
        // Each slot starts with an 8-byte timestamp (`u64`) followed by NV12 bytes.
        let slot_stride = 8u32.saturating_add(frame_bytes);
        let interval = 10_000_000u64 / u64::from(fps.max(1));
        Self {
            write_idx: 0,
            read_idx: 0,
            state: OBS_QUEUE_STATE_READY,
            offsets: [
                hdr_size,
                hdr_size.saturating_add(slot_stride),
                hdr_size.saturating_add(slot_stride.saturating_mul(2)),
            ],
            type_: 0, // VIDEO_FORMAT_NV12 in obs-virtualcam
            cx: width,
            cy: height,
            interval,
            reserved: [0; 8],
        }
    }

    pub fn total_mapping_size(frame_bytes: usize) -> usize {
        std::mem::size_of::<Self>() + 3 * (8 + frame_bytes)
    }

    /// Computes the target ring slot for `current_seq`, updates `read_idx` to the
    /// just-written slot index, advances `write_idx` to the next slot, and returns
    /// `(slot_idx, next_seq)`.
    pub fn advance_slot_indices(&mut self, current_seq: u32) -> (usize, u32) {
        let published_idx = current_seq;
        let slot_idx = (published_idx as usize) % 3;
        let next_seq = published_idx.wrapping_add(1);
        self.read_idx = published_idx;
        self.write_idx = next_seq;
        self.state = OBS_QUEUE_STATE_READY;
        (slot_idx, next_seq)
    }
}

pub fn is_obs_virtual_device_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    lower.contains("obs virtual camera") || lower == "obs-camera" || lower == "obs cam"
}

pub fn find_linux_obs_device(virtual_devices: &[CameraDevice]) -> Option<&CameraDevice> {
    virtual_devices
        .iter()
        .find(|d| d.accessible && d.can_output && is_obs_virtual_device_name(&d.name))
}

pub fn parse_macos_obs_extension(systemextensions_output: &str) -> bool {
    systemextensions_output.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        lower.contains(OBS_MAC_EXTENSION_BUNDLE_ID) && lower.contains("[activated enabled]")
    })
}

#[cfg(target_os = "windows")]
pub mod windows_bridge {
    use super::*;
    use crate::{
        camera::{yuv_buffer_size, FrameSink, PixelFormat},
        sidecar::Failure,
    };
    use std::{
        ffi::c_void,
        process::{Command, Stdio},
        ptr,
        sync::atomic::{fence, Ordering},
        time::{SystemTime, UNIX_EPOCH},
    };

    const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;
    const PAGE_READWRITE: u32 = 0x04;
    const FILE_MAP_WRITE: u32 = 0x0002;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileMappingW(
            h_file: *mut c_void,
            lp_attributes: *const c_void,
            fl_protect: u32,
            dw_max_high: u32,
            dw_max_low: u32,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn MapViewOfFile(
            h_mapping: *mut c_void,
            dw_access: u32,
            dw_off_high: u32,
            dw_off_low: u32,
            dw_bytes: usize,
        ) -> *mut c_void;
        fn UnmapViewOfFile(lp_base: *const c_void) -> i32;
        fn CloseHandle(h_obj: *mut c_void) -> i32;
    }

    pub fn is_obs_virtualcam_registered() -> bool {
        OBS_WIN_CLSIDS.iter().any(|key| {
            Command::new("reg")
                .args(["query", key])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        })
    }

    pub struct ObsWindowsSharedQueueSink {
        handle: *mut c_void,
        view: *mut u8,
        mapping_size: usize,
        header: ObsQueueHeader,
        width: u32,
        height: u32,
        frame_seq: u32,
    }

    unsafe impl Send for ObsWindowsSharedQueueSink {}

    impl ObsWindowsSharedQueueSink {
        pub fn open(width: u32, height: u32, fps: u32) -> Result<Self, Failure> {
            let frame_bytes = yuv_buffer_size(width, height);
            let mapping_size = ObsQueueHeader::total_mapping_size(frame_bytes);
            let size_u64 = mapping_size as u64;
            let size_high = (size_u64 >> 32) as u32;
            let size_low = (size_u64 & 0xFFFF_FFFF) as u32;
            let wide: Vec<u16> = OBS_WIN_SHM_NAME
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let handle = unsafe {
                CreateFileMappingW(
                    INVALID_HANDLE_VALUE,
                    ptr::null(),
                    PAGE_READWRITE,
                    size_high,
                    size_low,
                    wide.as_ptr(),
                )
            };
            if handle.is_null() {
                return Err(Failure::new(
                    "vcam-obs-shm-failed",
                    "Не удалось создать буфер OBS Virtual Camera.",
                ));
            }
            let view = unsafe { MapViewOfFile(handle, FILE_MAP_WRITE, 0, 0, mapping_size) };
            if view.is_null() {
                unsafe {
                    CloseHandle(handle);
                }
                return Err(Failure::new(
                    "vcam-obs-map-failed",
                    "Не удалось отобразить буфер OBS Virtual Camera.",
                ));
            }
            let mut header = ObsQueueHeader::new(width, height, fps, frame_bytes as u32);
            header.state = OBS_QUEUE_STATE_STARTING;
            unsafe {
                ptr::write_volatile(view.cast::<ObsQueueHeader>(), header);
            }
            Ok(Self {
                handle,
                view: view.cast::<u8>(),
                mapping_size,
                header,
                width,
                height,
                frame_seq: 0,
            })
        }
    }

    impl Drop for ObsWindowsSharedQueueSink {
        fn drop(&mut self) {
            if !self.view.is_null() {
                self.header.state = OBS_QUEUE_STATE_STOPPING;
                unsafe {
                    ptr::write_volatile(self.view.cast::<ObsQueueHeader>(), self.header);
                    UnmapViewOfFile(self.view.cast::<c_void>());
                }
                self.view = ptr::null_mut();
            }
            if !self.handle.is_null() {
                unsafe {
                    CloseHandle(self.handle);
                }
                self.handle = ptr::null_mut();
            }
        }
    }

    impl FrameSink for ObsWindowsSharedQueueSink {
        fn write_frame(&mut self, bytes: &[u8]) -> Result<(), String> {
            let expected = yuv_buffer_size(self.width, self.height);
            if bytes.len() != expected {
                return Err("Некорректный размер NV12-кадра для OBS Virtual Camera.".into());
            }
            let (slot_idx, next_seq) = self.header.advance_slot_indices(self.frame_seq);
            let offset = self.header.offsets[slot_idx] as usize;
            if offset + 8 + bytes.len() > self.mapping_size {
                return Err("Переполнение слота очереди OBS Virtual Camera.".into());
            }
            let ts_100ns = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| (d.as_nanos() / 100) as u64)
                .unwrap_or(0);
            unsafe {
                ptr::copy_nonoverlapping(
                    ts_100ns.to_le_bytes().as_ptr(),
                    self.view.add(offset),
                    8,
                );
                ptr::copy_nonoverlapping(bytes.as_ptr(), self.view.add(offset + 8), bytes.len());
                fence(Ordering::Release);
                ptr::write_volatile(self.view.cast::<ObsQueueHeader>(), self.header);
            }
            self.frame_seq = next_seq;
            Ok(())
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
            OBS_WIN_SHM_NAME
        }
    }
}

#[cfg(target_os = "macos")]
pub fn is_macos_obs_installed() -> bool {
    use std::{
        path::Path,
        process::{Command, Stdio},
    };
    if Path::new(OBS_MAC_DAL_PLUGIN_PATH).exists() {
        return true;
    }
    if let Ok(output) = Command::new("systemextensionsctl")
        .arg("list")
        .stdin(Stdio::null())
        .output()
    {
        if output.status.success()
            && parse_macos_obs_extension(&String::from_utf8_lossy(&output.stdout))
        {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_obs_virtual_camera_names_and_queue_offsets() {
        assert!(is_obs_virtual_device_name("OBS Virtual Camera"));
        assert!(is_obs_virtual_device_name("obs-camera"));
        assert!(!is_obs_virtual_device_name("HD USB Camera"));

        let frame_bytes = (1280 * 720 * 3 / 2) as u32;
        let hdr = ObsQueueHeader::new(1280, 720, 30, frame_bytes);
        assert_eq!(hdr.cx, 1280);
        assert_eq!(hdr.cy, 720);
        assert_eq!(hdr.state, OBS_QUEUE_STATE_READY);
        assert!(hdr.offsets[1] > hdr.offsets[0]);
        assert!(hdr.offsets[2] > hdr.offsets[1]);
        assert_eq!(
            ObsQueueHeader::total_mapping_size(frame_bytes as usize),
            (hdr.offsets[2] as usize) + 8 + (frame_bytes as usize)
        );

        let mut hdr = hdr;
        let mut seq = 0u32;
        for expected_slot in [0usize, 1, 2, 0] {
            let (slot, next_seq) = hdr.advance_slot_indices(seq);
            assert_eq!(slot, expected_slot);
            assert_eq!((hdr.read_idx as usize) % 3, slot);
            assert_eq!(hdr.write_idx, hdr.read_idx.wrapping_add(1));
            assert_eq!(next_seq, hdr.write_idx);
            seq = next_seq;
        }
    }

    #[test]
    fn parses_macos_obs_system_extension_output() {
        let out = "*\t*\tTEAMOBS\tcom.obsproject.obs-studio.mac-camera-extension (30.1/1)\tOBS Camera\t[activated enabled]\n";
        assert!(parse_macos_obs_extension(out));
        assert!(!parse_macos_obs_extension("empty"));
    }
}
