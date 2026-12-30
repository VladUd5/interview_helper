#[allow(dead_code)]
pub const MACOS_SHM_FILENAME: &str = "replika-vcam-nv12.shm";
#[allow(dead_code)]
pub const MACOS_APP_GROUP_ID: &str = "group.local.replika.desktop";
#[allow(dead_code)]
pub const MACOS_SYSTEM_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.LoginItems-Settings.extension";

/// Resolves the macOS shared-memory path for host <-> CMIOExtension IPC:
/// 1. Explicit `REPLIKA_MACOS_SHM_PATH` override if configured;
/// 2. Shared App Group container `~/Library/Group Containers/group.local.replika.desktop/`
///    (accessible from both host app and sandboxed CMIOExtension);
/// 3. Fallback to `$TMPDIR/replika-vcam-nv12.shm`.
#[allow(dead_code)]
pub fn resolve_macos_shm_path(
    env_override: Option<&str>,
    home: Option<&str>,
    tmpdir: Option<&str>,
    prefer_app_group: bool,
) -> std::path::PathBuf {
    if let Some(explicit) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
        return std::path::PathBuf::from(explicit);
    }
    if prefer_app_group {
        if let Some(h) = home.map(str::trim).filter(|s| !s.is_empty()) {
            return std::path::PathBuf::from(h)
                .join("Library")
                .join("Group Containers")
                .join(MACOS_APP_GROUP_ID)
                .join(MACOS_SHM_FILENAME);
        }
    }
    let base = tmpdir
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("/tmp"));
    base.join(MACOS_SHM_FILENAME)
}

/// Parses `systemextensionsctl list` output to determine whether the
/// Replika CoreMediaIO Camera Extension is installed and activated.
#[allow(dead_code)]
pub fn parse_systemextensionsctl_output(output: &str) -> bool {
    output.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        (lower.contains("local.replika.desktop.camera")
            || lower.contains("replika")
            || lower.contains("hd usb camera"))
            && lower.contains("[activated enabled]")
    })
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use crate::{
        camera::{
            shm::{
                next_seqlock_pair, total_shm_size, ShmFrameHeader, SHM_FRAME_SEQ_OFFSET,
                SHM_HEADER_LEN,
            },
            yuv_buffer_size, CameraBackend, CameraDevice, CameraDiagnostics, FrameSink,
            PixelFormat, DEFAULT_CARD_LABEL,
        },
        sidecar::Failure,
    };
    use std::{
        fs::OpenOptions,
        os::unix::{fs::OpenOptionsExt, io::AsRawFd},
        path::{Path, PathBuf},
        process::{Command, Stdio},
        ptr,
        sync::atomic::{fence, Ordering},
    };

    fn macos_shm_path() -> PathBuf {
        let env_override = std::env::var("REPLIKA_MACOS_SHM_PATH").ok();
        let home = std::env::var("HOME").ok();
        let tmpdir = std::env::var("TMPDIR").ok();
        let app_group_dir = home.as_deref().map(|h| {
            PathBuf::from(h)
                .join("Library")
                .join("Group Containers")
                .join(MACOS_APP_GROUP_ID)
        });
        let prefer_app_group = app_group_dir.as_ref().is_some_and(|dir| {
            dir.is_dir() || std::fs::create_dir_all(dir).is_ok()
        });
        resolve_macos_shm_path(
            env_override.as_deref(),
            home.as_deref(),
            tmpdir.as_deref(),
            prefer_app_group,
        )
    }

    pub struct MacOsSharedMemorySink {
        view: *mut u8,
        mapping_size: usize,
        width: u32,
        height: u32,
        fps: u32,
        frame_seq: u64,
        device_path: String,
    }

    // SAFETY: `MacOsSharedMemorySink` owns its mmap region exclusively and is driven
    // by a single camera writer thread.
    unsafe impl Send for MacOsSharedMemorySink {}

    impl MacOsSharedMemorySink {
        pub fn open(width: u32, height: u32, fps: u32) -> Result<Self, Failure> {
            let path = macos_shm_path();
            let mapping_size = total_shm_size(width, height);
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .mode(0o600)
                .open(&path)
                .map_err(|_| {
                    Failure::new(
                        "vcam-shm-open-failed",
                        "Не удалось открыть общий буфер виртуальной камеры macOS.",
                    )
                })?;
            file.set_len(mapping_size as u64).map_err(|_| {
                Failure::new(
                    "vcam-shm-resize-failed",
                    "Не удалось выделить память под буфер виртуальной камеры macOS.",
                )
            })?;

            // SAFETY: `file` is open R/W and resized to `mapping_size`.
            let mapped = unsafe {
                libc::mmap(
                    ptr::null_mut(),
                    mapping_size,
                    libc::PROT_READ | libc::PROT_WRITE,
                    libc::MAP_SHARED,
                    file.as_raw_fd(),
                    0,
                )
            };
            if mapped == libc::MAP_FAILED {
                return Err(Failure::new(
                    "vcam-shm-map-failed",
                    "Не удалось отобразить буфер виртуальной камеры macOS.",
                ));
            }

            let view = mapped.cast::<u8>();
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
                view,
                mapping_size,
                width,
                height,
                fps,
                frame_seq: 0,
                device_path: path.to_string_lossy().into_owned(),
            })
        }
    }

    impl Drop for MacOsSharedMemorySink {
        fn drop(&mut self) {
            if !self.view.is_null() {
                // SAFETY: `self.view` was returned by `libc::mmap` with `self.mapping_size`.
                unsafe {
                    libc::munmap(self.view.cast(), self.mapping_size);
                }
                self.view = ptr::null_mut();
            }
        }
    }

    impl FrameSink for MacOsSharedMemorySink {
        fn write_frame(&mut self, bytes: &[u8]) -> Result<(), String> {
            let expected = yuv_buffer_size(self.width, self.height);
            if bytes.len() != expected || SHM_HEADER_LEN + bytes.len() > self.mapping_size {
                return Err("Некорректный размер NV12-кадра для macOS SHM.".into());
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

            // SAFETY: Seqlock protocol prevents CMIOExtension from reading torn NV12 planes.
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

    fn is_cmio_extension_activated() -> bool {
        let Ok(output) = Command::new("systemextensionsctl")
            .arg("list")
            .stdin(Stdio::null())
            .output()
        else {
            return false;
        };
        if !output.status.success() {
            return false;
        }
        parse_systemextensionsctl_output(&String::from_utf8_lossy(&output.stdout))
    }

    pub fn diagnose() -> CameraDiagnostics {
        let activated = is_cmio_extension_activated();
        let obs_available = crate::camera::obs_vcam::is_macos_obs_installed();
        let shm_path = macos_shm_path().to_string_lossy().into_owned();
        let virtual_devices = if activated {
            vec![CameraDevice {
                path: shm_path.clone(),
                name: DEFAULT_CARD_LABEL.to_owned(),
                driver: "CoreMediaIO".into(),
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
            module_loaded: activated,
            virtual_device_ready: activated,
            recommended_device: activated.then_some(shm_path),
            setup_command: format!("open \"{MACOS_SYSTEM_SETTINGS_URL}\""),
            error: (!activated).then(|| {
                "Расширение камеры Replika (CoreMediaIO) не активировано в Системных настройках."
                    .into()
            }),
            virtual_devices,
            physical_devices: Vec::new(),
            backend: if activated || !obs_available {
                CameraBackend::MacOsCmio
            } else {
                CameraBackend::ObsVirtualCam
            },
            can_auto_setup: true,
            secure_boot_enabled: false,
            setup_hint: Some(if activated {
                "Расширение камеры Replika (CoreMediaIO) активно. Выберите «HD USB Camera» в Zoom, Meet, Teams или Discord."
                    .into()
            } else {
                "Откройте Системные настройки → Общие → Объекты входа и расширения → Расширения камеры и включите Replika."
                    .into()
            }),
            pipewire_available: false,
            obs_available,
            exclusive_caps_ok: true,
            distro_id: None,
        }
    }

    pub fn run_one_click_setup(_platform_dir: Option<&Path>) -> Result<CameraDiagnostics, Failure> {
        let status = Command::new("open")
            .arg(MACOS_SYSTEM_SETTINGS_URL)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|_| {
                Failure::new(
                    "vcam-macos-open-failed",
                    "Не удалось открыть Системные настройки macOS.",
                )
            })?;
        if !status.success() {
            return Err(Failure::new(
                "vcam-macos-open-failed",
                "Не удалось открыть раздел расширений камеры в Системных настройках.",
            ));
        }
        Ok(diagnose())
    }
}

#[cfg(target_os = "macos")]
pub use platform::{diagnose, run_one_click_setup, MacOsSharedMemorySink};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_activated_replika_cmio_extension() {
        let active = "1 extension(s)\n--- com.apple.system_extension.cmio\nenabled\tactive\tteamID\tbundleID\n*\t*\tTEAM123\tlocal.replika.desktop.camera (1.0/1)\tReplika Camera\t[activated enabled]\n";
        assert!(parse_systemextensionsctl_output(active));

        let waiting = "1 extension(s)\n\t\tTEAM123\tlocal.replika.desktop.camera (1.0/1)\tReplika Camera\t[activated waiting for user]\n";
        assert!(!parse_systemextensionsctl_output(waiting));

        let other = "1 extension(s)\n*\t*\tTEAM999\tcom.example.other.camera (1.0/1)\tOther\t[activated enabled]\n";
        assert!(!parse_systemextensionsctl_output(other));
    }

    #[test]
    fn resolves_macos_shm_path_with_env_app_group_and_tmpdir_fallback() {
        let explicit = resolve_macos_shm_path(Some("/custom/vcam.shm"), Some("/Users/u"), Some("/tmp"), true);
        assert_eq!(explicit, std::path::PathBuf::from("/custom/vcam.shm"));

        let grouped = resolve_macos_shm_path(None, Some("/Users/u"), Some("/tmp"), true);
        assert!(grouped.to_string_lossy().contains(MACOS_APP_GROUP_ID));
        assert!(grouped.to_string_lossy().ends_with(MACOS_SHM_FILENAME));

        let fallback = resolve_macos_shm_path(None, Some("/Users/u"), Some("/var/tmp"), false);
        assert_eq!(fallback, std::path::PathBuf::from("/var/tmp").join(MACOS_SHM_FILENAME));
    }
}
