use super::{
    frame_buffer_size, linux_pipewire, obs_vcam, CameraBackend, CameraDevice, CameraDiagnostics,
    FrameSink, PixelFormat, DEFAULT_CARD_LABEL, DEFAULT_VIDEO_NR, MODPROBE_COMMAND,
};
use crate::sidecar::Failure;
use std::{
    ffi::CString,
    fs::{self, File, OpenOptions},
    io::Write,
    mem,
    os::unix::{fs::OpenOptionsExt, io::AsRawFd},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const V4L2_BUF_TYPE_VIDEO_OUTPUT: u32 = 2;
const V4L2_FIELD_NONE: u32 = 1;
const V4L2_CAP_VIDEO_CAPTURE: u32 = 0x0000_0001;
const V4L2_CAP_VIDEO_OUTPUT: u32 = 0x0000_0002;
const V4L2_CAP_DEVICE_CAPS: u32 = 0x8000_0000;

const V4L2_PIX_FMT_YUV420: u32 = 0x3231_5559; // 'YU12'
const V4L2_PIX_FMT_NV12: u32 = 0x3231_564E; // 'NV12'
const V4L2_PIX_FMT_YUYV: u32 = 0x5659_5559; // 'YUYV'

// Verified against <linux/videodev2.h> on Linux x86_64:
// sizeof(v4l2_capability) = 104, sizeof(v4l2_format) = 208, sizeof(v4l2_streamparm) = 204.
const VIDIOC_QUERYCAP: libc::c_ulong = 0x8068_5600;
const VIDIOC_S_FMT: libc::c_ulong = 0xC0D0_5605;
const VIDIOC_S_PARM: libc::c_ulong = 0xC0CC_5616;

const SETUP_SCRIPT_NAME: &str = "setup-v4l2loopback.sh";
const UDEV_POLL_TIMEOUT: Duration = Duration::from_secs(2);
const UDEV_POLL_INTERVAL: Duration = Duration::from_millis(100);

#[repr(C)]
struct V4l2Capability {
    driver: [u8; 16],
    card: [u8; 32],
    bus_info: [u8; 32],
    version: u32,
    capabilities: u32,
    device_caps: u32,
    reserved: [u32; 3],
}

#[repr(C)]
#[derive(Copy, Clone)]
struct V4l2PixFormat {
    width: u32,
    height: u32,
    pixelformat: u32,
    field: u32,
    bytesperline: u32,
    sizeimage: u32,
    colorspace: u32,
    priv_: u32,
    flags: u32,
    ycbcr_enc: u32,
    quantization: u32,
    xfer_func: u32,
}

#[repr(C)]
union V4l2FormatUnion {
    pix: V4l2PixFormat,
    raw_data: [u8; 200],
    _align: usize,
}

#[repr(C)]
struct V4l2Format {
    type_: u32,
    fmt: V4l2FormatUnion,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct V4l2Fract {
    numerator: u32,
    denominator: u32,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct V4l2OutputParm {
    capability: u32,
    outputmode: u32,
    timeperframe: V4l2Fract,
    extendedmode: u32,
    writebuffers: u32,
    reserved: [u32; 4],
}

#[repr(C)]
union V4l2StreamParmUnion {
    output: V4l2OutputParm,
    raw_data: [u8; 200],
}

#[repr(C)]
struct V4l2StreamParm {
    type_: u32,
    parm: V4l2StreamParmUnion,
}

fn cstr_bytes_to_string(bytes: &[u8]) -> String {
    let len = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    String::from_utf8_lossy(&bytes[..len]).trim().to_owned()
}

fn is_rw_accessible(path: &str) -> bool {
    let Ok(cpath) = CString::new(path) else {
        return false;
    };
    // SAFETY: `cpath` is a valid NUL-terminated C string.
    unsafe { libc::access(cpath.as_ptr(), libc::R_OK | libc::W_OK) == 0 }
}

fn is_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let Ok(cpath) = CString::new(path.to_string_lossy().as_bytes()) else {
        return false;
    };
    // SAFETY: `cpath` is a valid NUL-terminated C string.
    unsafe { libc::access(cpath.as_ptr(), libc::X_OK) == 0 }
}

fn parse_secure_boot_efivar(bytes: &[u8]) -> Option<bool> {
    // EFI variable format: 4-byte attributes header + 1-byte SecureBoot flag.
    if bytes.len() < 5 {
        return None;
    }
    Some(*bytes.last().unwrap_or(&0) == 1)
}

pub fn is_secure_boot_enabled() -> bool {
    if let Ok(entries) = fs::read_dir("/sys/firmware/efi/efivars") {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_string_lossy().starts_with("SecureBoot-") {
                if let Ok(bytes) = fs::read(entry.path()) {
                    if let Some(enabled) = parse_secure_boot_efivar(&bytes) {
                        return enabled;
                    }
                }
            }
        }
    }

    let Ok(output) = Command::new("mokutil")
        .arg("--sb-state")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    String::from_utf8_lossy(&output.stdout)
        .to_ascii_lowercase()
        .contains("secureboot enabled")
}

fn kernel_release() -> Option<String> {
    let mut uts: libc::utsname = unsafe { mem::zeroed() };
    // SAFETY: `uts` is a valid mutable `libc::utsname` buffer.
    if unsafe { libc::uname(&mut uts) } != 0 {
        return None;
    }
    // SAFETY: `uts.release` is a NUL-terminated C string filled by `uname`.
    let bytes: Vec<u8> = uts
        .release
        .iter()
        .take_while(|&&c| c != 0)
        .map(|&c| c as u8)
        .collect();
    let release = String::from_utf8_lossy(&bytes).trim().to_owned();
    (!release.is_empty()).then_some(release)
}

pub fn is_v4l2loopback_installed() -> bool {
    let modinfo_ok = Command::new("modinfo")
        .arg("v4l2loopback")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if modinfo_ok {
        return true;
    }

    let Some(release) = kernel_release() else {
        return false;
    };
    let modules_root = Path::new("/lib/modules").join(release);
    if let Ok(dep) = fs::read_to_string(modules_root.join("modules.dep")) {
        if dep.contains("v4l2loopback.ko") {
            return true;
        }
    }
    for subdir in ["updates/dkms", "extra", "kernel/drivers/media/v4l2-core"] {
        let dir = modules_root.join(subdir);
        if let Ok(entries) = fs::read_dir(dir) {
            if entries
                .flatten()
                .any(|e| e.file_name().to_string_lossy().starts_with("v4l2loopback.ko"))
            {
                return true;
            }
        }
    }
    false
}

pub fn has_pkexec() -> bool {
    for candidate in ["/usr/bin/pkexec", "/bin/pkexec"] {
        if is_executable(Path::new(candidate)) {
            return true;
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            if is_executable(&dir.join("pkexec")) {
                return true;
            }
        }
    }
    false
}

pub fn resolve_setup_script(platform_dir: Option<&Path>) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(dir) = platform_dir {
        candidates.push(dir.join(SETUP_SCRIPT_NAME));
    }
    candidates.push(PathBuf::from("/usr/lib/Replika/platform").join(SETUP_SCRIPT_NAME));
    #[cfg(debug_assertions)]
    candidates.push(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("packaging")
            .join(SETUP_SCRIPT_NAME),
    );

    for candidate in candidates {
        if candidate.is_file() {
            if let Ok(canonical) = fs::canonicalize(&candidate) {
                if canonical.is_file() && canonical.is_absolute() && is_executable(&canonical) {
                    return Some(canonical);
                }
            }
        }
    }
    None
}

fn query_device(path: &str, skip_open: bool) -> Option<CameraDevice> {
    let accessible = is_rw_accessible(path);
    // When our own V4l2Sink is actively streaming to `path`, avoid calling open() on it:
    // v4l2loopback 0.12.x with exclusive_caps=1 can lose VIDEO_OUTPUT if a second fd
    // overlaps writer teardown. Read sysfs metadata without opening the device instead.
    let file = if skip_open {
        None
    } else {
        // Open read-only + non-blocking for VIDIOC_QUERYCAP so probing never
        // contends with active capture streams or exclusive_caps v4l2loopback sinks.
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(path)
            .ok()
    };
    if let Some(file) = file {
        let mut cap: V4l2Capability = unsafe { mem::zeroed() };
        // SAFETY: `file` is a valid V4L2 descriptor and `cap` matches `struct v4l2_capability`.
        let rc = unsafe { libc::ioctl(file.as_raw_fd(), VIDIOC_QUERYCAP as _, &mut cap) };
        if rc == 0 {
            let caps = if (cap.capabilities & V4L2_CAP_DEVICE_CAPS) != 0 {
                cap.device_caps
            } else {
                cap.capabilities
            };
            let driver = cstr_bytes_to_string(&cap.driver);
            let name = cstr_bytes_to_string(&cap.card);
            let lower_name = name.to_ascii_lowercase();
            let is_virtual = driver.eq_ignore_ascii_case("v4l2 loopback")
                || driver.to_ascii_lowercase().contains("loopback")
                || lower_name.contains(&DEFAULT_CARD_LABEL.to_ascii_lowercase())
                || lower_name.contains("replika camera");
            return Some(CameraDevice {
                path: path.to_owned(),
                name: if name.is_empty() { path.to_owned() } else { name },
                driver,
                is_virtual,
                can_capture: (caps & V4L2_CAP_VIDEO_CAPTURE) != 0,
                can_output: (caps & V4L2_CAP_VIDEO_OUTPUT) != 0,
                accessible,
            });
        }
    }

    // Fallback to sysfs metadata if device exists but permissions prevent opening.
    let dev_name = Path::new(path).file_name()?.to_str()?;
    let sys_name_path = format!("/sys/class/video4linux/{dev_name}/name");
    let name = fs::read_to_string(sys_name_path)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.to_owned());
    let lower_name = name.to_ascii_lowercase();
    let is_virtual = lower_name.contains(&DEFAULT_CARD_LABEL.to_ascii_lowercase())
        || lower_name.contains("replika camera")
        || lower_name.contains("v4l2loopback")
        || dev_name == format!("video{DEFAULT_VIDEO_NR}");
    Some(CameraDevice {
        path: path.to_owned(),
        name,
        driver: if is_virtual {
            "v4l2 loopback".into()
        } else {
            "unknown".into()
        },
        is_virtual,
        can_capture: !is_virtual,
        can_output: is_virtual,
        accessible,
    })
}

#[allow(dead_code)]
pub fn list_devices() -> (Vec<CameraDevice>, Vec<CameraDevice>) {
    list_devices_with_active(None)
}

pub fn list_devices_with_active(active_device: Option<&str>) -> (Vec<CameraDevice>, Vec<CameraDevice>) {
    let mut virtual_devices = Vec::new();
    let mut physical_devices = Vec::new();

    if let Ok(entries) = fs::read_dir("/dev") {
        let mut paths: Vec<(u32, String)> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let nr = name.strip_prefix("video")?.parse::<u32>().ok()?;
                Some((nr, format!("/dev/{name}")))
            })
            .collect();
        paths.sort_by_key(|(nr, _)| *nr);

        for (_, path) in paths {
            let skip_open = active_device.is_some_and(|active| active == path);
            if let Some(dev) = query_device(&path, skip_open) {
                if dev.is_virtual {
                    virtual_devices.push(dev);
                } else if dev.can_capture {
                    physical_devices.push(dev);
                }
            }
        }
    }

    (virtual_devices, physical_devices)
}

fn parse_os_release_distro(contents: &str) -> Option<String> {
    let mut id = None;
    let mut id_like = None;
    for line in contents.lines() {
        let trimmed = line.trim();
        if let Some(val) = trimmed.strip_prefix("ID=") {
            id = Some(val.trim_matches('"').trim_matches('\'').to_ascii_lowercase());
        } else if let Some(val) = trimmed.strip_prefix("ID_LIKE=") {
            id_like = Some(val.trim_matches('"').trim_matches('\'').to_ascii_lowercase());
        }
    }
    id.filter(|s| !s.is_empty()).or_else(|| {
        id_like
            .and_then(|s| s.split_whitespace().next().map(str::to_owned))
            .filter(|s| !s.is_empty())
    })
}

pub fn detect_distro_id() -> Option<String> {
    fs::read_to_string("/etc/os-release")
        .ok()
        .and_then(|raw| parse_os_release_distro(&raw))
}

fn distro_install_command(distro: Option<&str>) -> &'static str {
    match distro.unwrap_or("") {
        "fedora" | "rhel" | "centos" | "rocky" | "almalinux" => {
            "sudo dnf install -y v4l2loopback akmod-v4l2loopback v4l-utils"
        }
        "arch" | "manjaro" | "endeavouros" | "cachyos" => {
            "sudo pacman -S --needed v4l2loopback-dkms v4l2loopback-utils v4l-utils"
        }
        _ => "sudo apt install -y v4l2loopback-dkms v4l2loopback-utils",
    }
}

fn parse_exclusive_caps_param(raw: &str) -> bool {
    let first = raw
        .trim()
        .split(',')
        .next()
        .unwrap_or("")
        .trim();
    matches!(first, "Y" | "y" | "1")
}

pub fn is_exclusive_caps_enabled() -> bool {
    let path = Path::new("/sys/module/v4l2loopback/parameters/exclusive_caps");
    if !path.exists() {
        return true;
    }
    fs::read_to_string(path)
        .ok()
        .is_none_or(|raw| parse_exclusive_caps_param(&raw))
}

pub fn diagnose() -> CameraDiagnostics {
    diagnose_with_active(None)
}

pub fn diagnose_with_active(active_device: Option<&str>) -> CameraDiagnostics {
    let module_loaded = Path::new("/sys/module/v4l2loopback").exists();
    let module_installed = module_loaded || is_v4l2loopback_installed();
    let secure_boot_enabled = is_secure_boot_enabled();
    let pipewire_available = linux_pipewire::is_pipewire_available();
    let distro_id = detect_distro_id();
    let exclusive_caps_ok = !module_loaded || is_exclusive_caps_enabled();
    let (virtual_devices, physical_devices) = list_devices_with_active(active_device);
    let obs_available = obs_vcam::find_linux_obs_device(&virtual_devices).is_some();

    let preferred_virtual = virtual_devices
        .iter()
        .find(|d| {
            (d.name.eq_ignore_ascii_case(DEFAULT_CARD_LABEL)
                || d.name.eq_ignore_ascii_case("Replika Camera"))
                && d.accessible
        })
        .or_else(|| {
            obs_vcam::find_linux_obs_device(&virtual_devices)
        })
        .or_else(|| virtual_devices.iter().find(|d| d.accessible && d.can_output))
        .or_else(|| virtual_devices.first());

    let virtual_device_ready = preferred_virtual.is_some_and(|d| d.accessible && d.can_output);
    let loopback_stuck_caps = preferred_virtual
        .is_some_and(|d| d.accessible && !d.can_output && !d.can_capture);
    let using_obs_fallback = preferred_virtual
        .is_some_and(|d| obs_vcam::is_obs_virtual_device_name(&d.name));
    let backend = if using_obs_fallback {
        CameraBackend::ObsVirtualCam
    } else {
        CameraBackend::V4l2Loopback
    };
    let can_auto_setup = !virtual_device_ready && has_pkexec() && module_installed;
    let pkg_cmd = distro_install_command(distro_id.as_deref());

    let error = if !module_loaded && !module_installed && virtual_devices.is_empty() {
        Some(format!(
            "Модуль ядра v4l2loopback не установлен. Установите пакеты драйвера ({pkg_cmd})."
        ))
    } else if !module_loaded && virtual_devices.is_empty() {
        Some("Модуль ядра v4l2loopback не загружен. Нажмите «Настроить камеру (1 клик)» или выполните команду ниже.".into())
    } else if virtual_devices.is_empty() {
        Some("Модуль v4l2loopback загружен, но виртуальное устройство /dev/video* не найдено.".into())
    } else if loopback_stuck_caps {
        Some("Виртуальная камера v4l2loopback потеряла состояние VIDEO_OUTPUT (известная особенность v4l2loopback 0.12.x). Нажмите «Настроить камеру (1 клик)» для перезагрузки модуля.".into())
    } else if !virtual_device_ready {
        Some("Нет прав на запись в виртуальную камеру (/dev/video*). Нажмите «Настроить камеру (1 клик)» для применения udev-правила или добавьте пользователя в группу video.".into())
    } else {
        None
    };

    let setup_hint = if !module_installed {
        Some(format!(
            "Установите пакеты v4l2loopback ({pkg_cmd}), затем нажмите «Настроить камеру (1 клик)»."
        ))
    } else if secure_boot_enabled && !virtual_device_ready {
        Some(
            "На этом ПК включён Secure Boot: если загрузка v4l2loopback завершится ошибкой, подпишите модуль через MOK (mokutil) или отключите Secure Boot в BIOS."
                .into(),
        )
    } else if !virtual_device_ready {
        Some(
            "Настройка в 1 клик загрузит v4l2loopback с exclusive_caps=1, добавит правило udev для доступа без перелогина и сохранит конфигурацию после перезагрузки."
                .into(),
        )
    } else if !exclusive_caps_ok {
        Some(
            "Модуль v4l2loopback загружен без exclusive_caps=1 (Chrome/WebRTC может скрывать камеру). Нажмите «Настроить камеру (1 клик)» для перезагрузки с exclusive_caps=1."
                .into(),
        )
    } else if using_obs_fallback {
        Some(
            "Активен мост совместимости OBS Virtual Camera. Выберите «OBS Virtual Camera» в Zoom, Google Meet, Teams или Discord."
                .into(),
        )
    } else {
        Some(
            "Виртуальная камера v4l2loopback готова (YU12 / NV12 / YUYV). Выберите «HD USB Camera» в Zoom, Google Meet, Teams или Discord."
                .into(),
        )
    };

    CameraDiagnostics {
        supported_os: true,
        module_loaded,
        virtual_device_ready,
        recommended_device: preferred_virtual.map(|d| d.path.clone()),
        setup_command: MODPROBE_COMMAND.into(),
        error,
        virtual_devices,
        physical_devices,
        backend,
        can_auto_setup,
        secure_boot_enabled,
        setup_hint,
        pipewire_available,
        obs_available,
        exclusive_caps_ok,
        distro_id,
    }
}

fn classify_pkexec_failure(exit_code: Option<i32>, stderr: &str, secure_boot: bool) -> Failure {
    if matches!(exit_code, Some(126) | Some(127)) {
        return Failure::new(
            "vcam-setup-cancelled",
            "Настройка отменена: не выданы права администратора.",
        );
    }
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("v4l2loopback-dkms") || lower.contains("не установлен") {
        return Failure::new(
            "vcam-module-missing",
            "Модуль ядра v4l2loopback не установлен. Установите пакеты v4l2loopback-dkms и v4l2loopback-utils.",
        );
    }
    if lower.contains("занято") || lower.contains("in use") {
        return Failure::new(
            "vcam-device-busy",
            "Виртуальная камера сейчас занята другой программой. Закройте Zoom или браузер и повторите попытку.",
        );
    }
    if secure_boot
        || lower.contains("secure boot")
        || lower.contains("key was rejected by service")
        || lower.contains("required key not available")
        || lower.contains("lockdown")
        || lower.contains("operation not permitted")
    {
        return Failure::new(
            "vcam-secure-boot",
            "Не удалось загрузить v4l2loopback: включён Secure Boot. Подпишите модуль ядра через MOK (mokutil) или отключите Secure Boot в BIOS.",
        );
    }
    Failure::new(
        "vcam-setup-failed",
        "Не удалось автоматически настроить v4l2loopback. Проверьте установку v4l2loopback-dkms или выполните команду вручную.",
    )
}

pub fn run_one_click_setup(platform_dir: Option<&Path>) -> Result<CameraDiagnostics, Failure> {
    let script_path = resolve_setup_script(platform_dir).ok_or_else(|| {
        Failure::new(
            "vcam-setup-script-missing",
            "Скрипт настройки виртуальной камеры не найден в каталоге приложения.",
        )
    })?;

    if !script_path.is_file() || !script_path.is_absolute() {
        return Err(Failure::new(
            "vcam-setup-script-invalid",
            "Некорректный путь к скрипту настройки виртуальной камеры.",
        ));
    }

    let output = Command::new("pkexec")
        .arg(&script_path)
        .arg("--persist")
        .stdin(Stdio::null())
        .output()
        .map_err(|err| match err.kind() {
            std::io::ErrorKind::NotFound => Failure::new(
                "vcam-pkexec-missing",
                "Утилита pkexec не найдена. Выполните настройку виртуальной камеры вручную через терминал.",
            ),
            _ => Failure::new(
                "vcam-pkexec-failed",
                "Не удалось запустить системный запрос прав администратора (pkexec).",
            ),
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(classify_pkexec_failure(
            output.status.code(),
            &stderr,
            is_secure_boot_enabled(),
        ));
    }

    // Wait up to 2 seconds for udev to apply TAG+="uaccess" and expose Replika Camera.
    let deadline = Instant::now() + UDEV_POLL_TIMEOUT;
    let mut latest = diagnose();
    while !latest.virtual_device_ready && Instant::now() < deadline {
        thread::sleep(UDEV_POLL_INTERVAL);
        latest = diagnose();
    }
    Ok(latest)
}

pub struct V4l2Sink {
    file: File,
    path: String,
    width: u32,
    height: u32,
    format: PixelFormat,
}

impl V4l2Sink {
    #[allow(dead_code)]
    pub fn open(path: &str, width: u32, height: u32, fps: u32) -> Result<Self, Failure> {
        Self::open_with_format(path, width, height, fps, None)
    }

    pub fn open_with_format(
        path: &str,
        width: u32,
        height: u32,
        fps: u32,
        preferred: Option<PixelFormat>,
    ) -> Result<Self, Failure> {
        let file = OpenOptions::new().read(true).write(true).open(path).map_err(|err| {
            match err.kind() {
                std::io::ErrorKind::NotFound => Failure::new(
                    "vcam-not-found",
                    format!("Устройство {path} не найдено. Проверьте, что загружен модуль v4l2loopback."),
                ),
                std::io::ErrorKind::PermissionDenied => Failure::new(
                    "vcam-permission-denied",
                    format!("Нет прав на доступ к {path}. Выполните настройку в 1 клик или добавьте пользователя в группу video."),
                ),
                _ => Failure::new(
                    "vcam-open-failed",
                    format!("Не удалось открыть виртуальную камеру {path}."),
                ),
            }
        })?;

        let mut cap: V4l2Capability = unsafe { mem::zeroed() };
        // SAFETY: `file` is a valid V4L2 descriptor and `cap` matches `struct v4l2_capability`.
        let rc = unsafe { libc::ioctl(file.as_raw_fd(), VIDIOC_QUERYCAP as _, &mut cap) };
        if rc != 0 {
            return Err(Failure::new(
                "vcam-not-virtual",
                format!("Устройство {path} не поддерживает V4L2 VIDIOC_QUERYCAP."),
            ));
        }
        let caps = if (cap.capabilities & V4L2_CAP_DEVICE_CAPS) != 0 {
            cap.device_caps
        } else {
            cap.capabilities
        };
        let driver = cstr_bytes_to_string(&cap.driver);
        let is_virtual = driver.eq_ignore_ascii_case("v4l2 loopback")
            || driver.to_ascii_lowercase().contains("loopback");
        if !is_virtual || (caps & V4L2_CAP_VIDEO_OUTPUT) == 0 {
            return Err(Failure::new(
                "vcam-not-virtual",
                format!("Устройство {path} не является виртуальной камерой v4l2loopback с поддержкой вывода."),
            ));
        }

        let mut candidates = Vec::with_capacity(4);
        if let Some(pref) = preferred {
            candidates.push(pref);
        }
        for fallback in [PixelFormat::Yuv420, PixelFormat::Nv12, PixelFormat::Yuyv] {
            if !candidates.contains(&fallback) {
                candidates.push(fallback);
            }
        }

        let format = candidates
            .into_iter()
            .find(|&candidate| try_set_format(&file, width, height, candidate).is_ok())
            .ok_or_else(|| {
                Failure::new(
                    "vcam-format-failed",
                    format!(
                        "Устройство {path} не приняло форматы YUV420/NV12/YUYV {width}×{height}."
                    ),
                )
            })?;

        let _ = try_set_fps(&file, fps);

        Ok(Self {
            file,
            path: path.to_owned(),
            width,
            height,
            format,
        })
    }
}

fn try_set_format(file: &File, width: u32, height: u32, format: PixelFormat) -> Result<(), ()> {
    let (expected_fourcc, expected_stride) = match format {
        PixelFormat::Yuv420 => (V4L2_PIX_FMT_YUV420, width),
        PixelFormat::Nv12 => (V4L2_PIX_FMT_NV12, width),
        PixelFormat::Yuyv => (V4L2_PIX_FMT_YUYV, width.saturating_mul(2)),
    };
    let expected_size = frame_buffer_size(format, width, height) as u32;
    let mut fmt: V4l2Format = unsafe { mem::zeroed() };
    fmt.type_ = V4L2_BUF_TYPE_VIDEO_OUTPUT;
    fmt.fmt.pix = V4l2PixFormat {
        width,
        height,
        pixelformat: expected_fourcc,
        field: V4L2_FIELD_NONE,
        bytesperline: expected_stride,
        sizeimage: expected_size,
        colorspace: 0,
        priv_: 0,
        flags: 0,
        ycbcr_enc: 0,
        quantization: 0,
        xfer_func: 0,
    };
    // SAFETY: `file` is an open V4L2 fd and `fmt` matches `struct v4l2_format`.
    let rc = unsafe { libc::ioctl(file.as_raw_fd(), VIDIOC_S_FMT as _, &mut fmt) };
    if rc != 0 {
        return Err(());
    }
    // Verify driver-negotiated format matches requested dimensions, fourcc, stride,
    // and buffer capacity (v4l2loopback rounds `sizeimage` up to a 4096-byte page boundary).
    let negotiated = unsafe { fmt.fmt.pix };
    if negotiated.pixelformat != expected_fourcc
        || negotiated.width != width
        || negotiated.height != height
        || (negotiated.bytesperline != 0 && negotiated.bytesperline != expected_stride)
        || negotiated.sizeimage < expected_size
        || negotiated.sizeimage > expected_size.saturating_add(4096)
    {
        return Err(());
    }
    Ok(())
}

fn try_set_fps(file: &File, fps: u32) -> Result<(), ()> {
    let mut parm: V4l2StreamParm = unsafe { mem::zeroed() };
    parm.type_ = V4L2_BUF_TYPE_VIDEO_OUTPUT;
    parm.parm.output.timeperframe = V4l2Fract {
        numerator: 1,
        denominator: fps.max(1),
    };
    // SAFETY: `file` is an open V4L2 fd and `parm` matches `struct v4l2_streamparm`.
    let rc = unsafe { libc::ioctl(file.as_raw_fd(), VIDIOC_S_PARM as _, &mut parm) };
    if rc == 0 {
        Ok(())
    } else {
        Err(())
    }
}

impl FrameSink for V4l2Sink {
    fn write_frame(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.file
            .write_all(bytes)
            .map_err(|_| format!("Ошибка записи кадра в {}.", self.path))
    }

    fn format(&self) -> PixelFormat {
        self.format
    }

    fn width(&self) -> u32 {
        self.width
    }

    fn height(&self) -> u32 {
        self.height
    }

    fn device_path(&self) -> &str {
        &self.path
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_efi_secure_boot_variable_bytes() {
        assert_eq!(parse_secure_boot_efivar(&[6, 0, 0, 0, 1]), Some(true));
        assert_eq!(parse_secure_boot_efivar(&[6, 0, 0, 0, 0]), Some(false));
        assert_eq!(parse_secure_boot_efivar(&[1]), None);
    }

    #[test]
    fn classifies_pkexec_cancellation_and_secure_boot_errors() {
        let cancelled = classify_pkexec_failure(Some(126), "", false);
        assert_eq!(cancelled.code, "vcam-setup-cancelled");
        assert!(cancelled.message.contains("Настройка отменена"));

        let cancelled_127 = classify_pkexec_failure(Some(127), "", false);
        assert_eq!(cancelled_127.code, "vcam-setup-cancelled");

        let sb = classify_pkexec_failure(Some(1), "modprobe: ERROR: could not insert 'v4l2loopback': Key was rejected by service", true);
        assert_eq!(sb.code, "vcam-secure-boot");
        assert!(sb.message.contains("Secure Boot"));

        let missing_with_sb = classify_pkexec_failure(Some(1), "Модуль ядра v4l2loopback не установлен (v4l2loopback-dkms)", true);
        assert_eq!(missing_with_sb.code, "vcam-module-missing");

        let busy_with_sb = classify_pkexec_failure(Some(1), "устройство /dev/video* сейчас занято другой программой", true);
        assert_eq!(busy_with_sb.code, "vcam-device-busy");

        let eperm = classify_pkexec_failure(Some(1), "modprobe: ERROR: could not insert 'v4l2loopback': Operation not permitted", false);
        assert_eq!(eperm.code, "vcam-secure-boot");
    }

    #[test]
    fn resolves_dev_setup_script_as_absolute_file() {
        let resolved = resolve_setup_script(None).expect("dev packaging script must resolve");
        assert!(resolved.is_absolute());
        assert!(resolved.is_file());
        assert_eq!(
            resolved.file_name().and_then(|s| s.to_str()),
            Some(SETUP_SCRIPT_NAME)
        );
    }

    #[test]
    fn parses_os_release_and_exclusive_caps_parameters() {
        assert_eq!(
            parse_os_release_distro("NAME=\"Fedora Linux\"\nID=fedora\n"),
            Some("fedora".into())
        );
        assert_eq!(
            distro_install_command(Some("fedora")),
            "sudo dnf install -y v4l2loopback akmod-v4l2loopback v4l-utils"
        );
        assert_eq!(
            distro_install_command(Some("arch")),
            "sudo pacman -S --needed v4l2loopback-dkms v4l2loopback-utils v4l-utils"
        );
        assert!(parse_exclusive_caps_param("Y,N,N,N\n"));
        assert!(parse_exclusive_caps_param("1,0,0,0\n"));
        assert!(!parse_exclusive_caps_param("N,N,N,N\n"));
    }

    #[test]
    fn negotiates_yu12_and_yuyv_and_writes_frames_to_live_v4l2loopback_when_available() {
        let _v4l2_guard = super::super::LIVE_V4L2_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let diag = diagnose();
        let Some(dev) = diag.recommended_device else {
            return;
        };
        if !diag.virtual_device_ready {
            return;
        }

        // Test YU12 (YUV420) negotiation + real frame write
        let mut sink_yu12 =
            V4l2Sink::open_with_format(&dev, 640, 360, 30, Some(PixelFormat::Yuv420))
                .expect("open live v4l2loopback in YU12");
        assert_eq!(sink_yu12.format(), PixelFormat::Yuv420);
        let rgba = vec![120u8; 640 * 360 * 4];
        let mut yu12 = vec![0u8; super::super::yuv_buffer_size(640, 360)];
        assert!(super::super::rgba_to_yuv420(&rgba, 640, 360, &mut yu12));
        sink_yu12.write_frame(&yu12).expect("write YU12 frame");
        drop(sink_yu12);

        // Test YUYV (4:2:2 packed) negotiation + real frame write
        let mut sink_yuyv =
            V4l2Sink::open_with_format(&dev, 640, 360, 30, Some(PixelFormat::Yuyv))
                .expect("open live v4l2loopback in YUYV");
        assert_eq!(sink_yuyv.format(), PixelFormat::Yuyv);
        let mut yuyv = vec![0u8; super::super::yuyv_buffer_size(640, 360)];
        assert!(super::super::rgba_to_yuyv(&rgba, 640, 360, &mut yuyv));
        sink_yuyv.write_frame(&yuyv).expect("write YUYV frame");
    }
}
