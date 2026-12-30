use super::CameraBackend;

#[allow(dead_code)]
pub const WINDOWS_SHM_NAME: &str = "Local\\ReplikaVirtualCameraNV12";
#[allow(dead_code)]
pub const WINDOWS_11_MIN_BUILD: u32 = 22000;

/// Selects the native Windows virtual camera backend based on OS build number:
/// Windows 11 (build >= 22000) supports `IMFVirtualCamera` (Media Foundation),
/// while Windows 10 falls back to a DirectShow virtual capture source filter.
#[allow(dead_code)]
pub fn detect_windows_backend(build_number: u32) -> CameraBackend {
    if build_number >= WINDOWS_11_MIN_BUILD {
        CameraBackend::WindowsMediaFoundation
    } else {
        CameraBackend::WindowsDirectShow
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::*;
    use crate::{
        camera::{
            shm::{
                next_seqlock_pair, total_shm_size, ShmFrameHeader, SHM_FRAME_SEQ_OFFSET,
                SHM_HEADER_LEN,
            },
            yuv_buffer_size, CameraDevice, CameraDiagnostics, FrameSink, PixelFormat,
            DEFAULT_CARD_LABEL,
        },
        sidecar::Failure,
    };
    use std::{
        ffi::c_void,
        path::Path,
        process::{Command, Stdio},
        ptr,
        sync::atomic::{fence, Ordering},
    };

    const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;
    const PAGE_READWRITE: u32 = 0x04;
    const FILE_MAP_WRITE: u32 = 0x0002;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileMappingW(
            h_file: *mut c_void,
            lp_file_mapping_attributes: *const c_void,
            fl_protect: u32,
            dw_maximum_size_high: u32,
            dw_maximum_size_low: u32,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn MapViewOfFile(
            h_file_mapping_object: *mut c_void,
            dw_desired_access: u32,
            dw_file_offset_high: u32,
            dw_file_offset_low: u32,
            dw_number_of_bytes_to_map: usize,
        ) -> *mut c_void;
        fn UnmapViewOfFile(lp_base_address: *const c_void) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    pub struct WindowsSharedMemorySink {
        handle: *mut c_void,
        view: *mut u8,
        mapping_size: usize,
        width: u32,
        height: u32,
        fps: u32,
        frame_seq: u64,
        device_path: String,
    }

    // SAFETY: `WindowsSharedMemorySink` owns its kernel mapping handle and mapped view
    // exclusively and is only accessed from a single writer thread.
    unsafe impl Send for WindowsSharedMemorySink {}

    impl WindowsSharedMemorySink {
        pub fn open(width: u32, height: u32, fps: u32) -> Result<Self, Failure> {
            let mapping_size = total_shm_size(width, height);
            let size_u64 = mapping_size as u64;
            let size_high = (size_u64 >> 32) as u32;
            let size_low = (size_u64 & 0xFFFF_FFFF) as u32;
            let wide_name: Vec<u16> = WINDOWS_SHM_NAME
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();

            // SAFETY: `wide_name` is NUL-terminated UTF-16 and arguments match Win32 ABI.
            let handle = unsafe {
                CreateFileMappingW(
                    INVALID_HANDLE_VALUE,
                    ptr::null(),
                    PAGE_READWRITE,
                    size_high,
                    size_low,
                    wide_name.as_ptr(),
                )
            };
            if handle.is_null() {
                return Err(Failure::new(
                    "vcam-shm-create-failed",
                    "Не удалось создать буфер виртуальной камеры Windows.",
                ));
            }

            // SAFETY: `handle` is a valid file mapping handle.
            let view = unsafe { MapViewOfFile(handle, FILE_MAP_WRITE, 0, 0, mapping_size) };
            if view.is_null() {
                unsafe {
                    CloseHandle(handle);
                }
                return Err(Failure::new(
                    "vcam-shm-map-failed",
                    "Не удалось отобразить буфер виртуальной камеры Windows.",
                ));
            }

            let view = view.cast::<u8>();
            let initial = ShmFrameHeader::new_nv12(
                width,
                height,
                fps,
                0,
                yuv_buffer_size(width, height) as u32,
            )
            .encode();
            // SAFETY: `view` points to `mapping_size >= SHM_HEADER_LEN` writable bytes.
            unsafe {
                ptr::copy_nonoverlapping(initial.as_ptr(), view, SHM_HEADER_LEN);
            }

            Ok(Self {
                handle,
                view,
                mapping_size,
                width,
                height,
                fps,
                frame_seq: 0,
                device_path: WINDOWS_SHM_NAME.to_owned(),
            })
        }
    }

    impl Drop for WindowsSharedMemorySink {
        fn drop(&mut self) {
            if !self.view.is_null() {
                // SAFETY: `self.view` was returned by `MapViewOfFile`.
                unsafe {
                    UnmapViewOfFile(self.view.cast::<c_void>());
                }
                self.view = ptr::null_mut();
            }
            if !self.handle.is_null() {
                // SAFETY: `self.handle` was returned by `CreateFileMappingW`.
                unsafe {
                    CloseHandle(self.handle);
                }
                self.handle = ptr::null_mut();
            }
        }
    }

    impl FrameSink for WindowsSharedMemorySink {
        fn write_frame(&mut self, bytes: &[u8]) -> Result<(), String> {
            let expected = yuv_buffer_size(self.width, self.height);
            if bytes.len() != expected || SHM_HEADER_LEN + bytes.len() > self.mapping_size {
                return Err("Некорректный размер NV12-кадра для Windows SHM.".into());
            }
            let (odd_seq, even_seq) = next_seqlock_pair(self.frame_seq);
            let header = ShmFrameHeader::new_nv12(
                self.width,
                self.height,
                self.fps,
                even_seq,
                bytes.len() as u32,
            )
            .encode();

            // SAFETY: Seqlock protocol prevents readers from observing torn NV12 planes:
            // 1. Publish odd `frame_seq` (write in progress) with volatile store + Release fence.
            // 2. Copy full NV12 payload.
            // 3. Release fence, then publish header metadata and even `frame_seq` last.
            unsafe {
                ptr::write_volatile(
                    self.view.add(SHM_FRAME_SEQ_OFFSET).cast::<u64>(),
                    odd_seq.to_le(),
                );
                fence(Ordering::Release);
                ptr::copy_nonoverlapping(bytes.as_ptr(), self.view.add(SHM_HEADER_LEN), bytes.len());
                fence(Ordering::Release);
                ptr::copy_nonoverlapping(header.as_ptr(), self.view, SHM_FRAME_SEQ_OFFSET);
                ptr::copy_nonoverlapping(
                    header[SHM_FRAME_SEQ_OFFSET + 8..].as_ptr(),
                    self.view.add(SHM_FRAME_SEQ_OFFSET + 8),
                    SHM_HEADER_LEN - (SHM_FRAME_SEQ_OFFSET + 8),
                );
                fence(Ordering::Release);
                ptr::write_volatile(
                    self.view.add(SHM_FRAME_SEQ_OFFSET).cast::<u64>(),
                    even_seq.to_le(),
                );
            }
            self.frame_seq = even_seq;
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
            &self.device_path
        }
    }

    fn current_windows_build() -> u32 {
        let Ok(output) = Command::new("reg")
            .args([
                "query",
                r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion",
                "/v",
                "CurrentBuildNumber",
            ])
            .stdin(Stdio::null())
            .output()
        else {
            return 0;
        };
        if !output.status.success() {
            return 0;
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        stdout
            .split_whitespace()
            .last()
            .and_then(|token| token.parse::<u32>().ok())
            .unwrap_or(0)
    }

    fn is_virtual_camera_driver_registered() -> bool {
        let keys = [
            r"HKLM\SOFTWARE\Replika\VirtualCamera",
            r"HKCU\SOFTWARE\Replika\VirtualCamera",
        ];
        keys.iter().any(|key| {
            Command::new("reg")
                .args(["query", key])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        })
    }

    pub fn diagnose() -> CameraDiagnostics {
        let build = current_windows_build();
        let native_backend = detect_windows_backend(build);
        let driver_ready = is_virtual_camera_driver_registered();
        let obs_available = crate::camera::obs_vcam::windows_bridge::is_obs_virtualcam_registered();
        let using_obs = !driver_ready && obs_available;
        let ready = driver_ready || using_obs;
        let backend = if using_obs {
            CameraBackend::ObsVirtualCam
        } else {
            native_backend
        };

        let (driver_name, setup_hint) = if using_obs {
            (
                "OBS Virtual Camera Bridge",
                "Активен мост совместимости OBS Virtual Camera (NV12 Shared Queue). Выберите «OBS Virtual Camera» в Zoom, Meet, Teams или Discord.",
            )
        } else {
            match native_backend {
                CameraBackend::WindowsMediaFoundation => (
                    "Media Foundation",
                    if driver_ready {
                        "Виртуальная камера Windows Media Foundation готова. Выберите «HD USB Camera» в Zoom, Meet, Teams или Discord."
                    } else {
                        "Установите компонент драйвера Replika Virtual Camera (Media Foundation / DirectShow) из установщика Windows."
                    },
                ),
                _ => (
                    "DirectShow",
                    if driver_ready {
                        "Виртуальная камера Windows DirectShow готова. Выберите «HD USB Camera» в Zoom, Meet, Teams или Discord."
                    } else {
                        "Зарегистрируйте COM/DirectShow-фильтр Replika Virtual Camera через установщик Windows (regsvr32)."
                    },
                ),
            }
        };

        let target_shm = if using_obs {
            crate::camera::obs_vcam::OBS_WIN_SHM_NAME.to_owned()
        } else {
            WINDOWS_SHM_NAME.to_owned()
        };

        let virtual_devices = if ready {
            vec![CameraDevice {
                path: target_shm.clone(),
                name: if using_obs {
                    "OBS Virtual Camera".into()
                } else {
                    DEFAULT_CARD_LABEL.to_owned()
                },
                driver: driver_name.to_owned(),
                is_virtual: true,
                can_capture: true,
                can_output: true,
                accessible: true,
            }]
        } else {
            Vec::new()
        };

        CameraDiagnostics {
            supported_os: true,
            module_loaded: ready,
            virtual_device_ready: ready,
            recommended_device: ready.then_some(target_shm),
            setup_command: "regsvr32 ReplikaVirtualCamera.dll".into(),
            error: (!ready).then(|| {
                "Драйвер виртуальной камеры Replika для Windows не зарегистрирован.".into()
            }),
            virtual_devices,
            physical_devices: Vec::new(),
            backend,
            can_auto_setup: false,
            secure_boot_enabled: false,
            setup_hint: Some(setup_hint.into()),
            pipewire_available: false,
            obs_available,
            exclusive_caps_ok: true,
            distro_id: None,
        }
    }

    pub fn run_one_click_setup(_platform_dir: Option<&Path>) -> Result<CameraDiagnostics, Failure> {
        let diag = diagnose();
        if diag.virtual_device_ready {
            return Ok(diag);
        }
        Err(Failure::new(
            "vcam-windows-setup-manual",
            "Запустите установщик Replika для Windows, чтобы зарегистрировать драйвер виртуальной камеры.",
        ))
    }
}

#[cfg(target_os = "windows")]
pub use platform::{diagnose, run_one_click_setup, WindowsSharedMemorySink};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_media_foundation_on_windows_11_and_directshow_on_windows_10() {
        assert_eq!(
            detect_windows_backend(22000),
            CameraBackend::WindowsMediaFoundation
        );
        assert_eq!(
            detect_windows_backend(22631),
            CameraBackend::WindowsMediaFoundation
        );
        assert_eq!(
            detect_windows_backend(19045),
            CameraBackend::WindowsDirectShow
        );
        assert_eq!(detect_windows_backend(0), CameraBackend::WindowsDirectShow);
    }
}
