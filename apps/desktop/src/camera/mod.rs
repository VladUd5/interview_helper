pub mod linux_pipewire;
#[cfg(target_os = "linux")]
pub mod linux_v4l2;
pub mod macos;
pub mod obs_vcam;
pub mod shm;
pub mod sidecar;
pub mod windows;

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};

use crate::sidecar::Failure;

pub const DEFAULT_WIDTH: u32 = 1280;
pub const DEFAULT_HEIGHT: u32 = 720;
pub const DEFAULT_FPS: u32 = 30;
pub const DEFAULT_CARD_LABEL: &str = "HD USB Camera";
pub const DEFAULT_VIDEO_NR: u32 = 10;
pub const FRAME_PACKET_MAGIC: u32 = 0x5250_4B46; // "RPKF"
pub const FRAME_PACKET_HEADER_LEN: usize = 16;

pub const MODPROBE_COMMAND: &str =
    "sudo modprobe v4l2loopback devices=1 video_nr=10 card_label=\"HD USB Camera\" exclusive_caps=1";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CameraBackend {
    V4l2Loopback,
    PipeWire,
    ObsVirtualCam,
    WindowsMediaFoundation,
    WindowsDirectShow,
    MacOsCmio,
    Unsupported,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PixelFormat {
    Yuv420,
    Nv12,
    Yuyv,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InputFrameFormat {
    Rgba = 0,
    Yuv420 = 1,
    Nv12 = 2,
    Yuyv = 3,
}

impl InputFrameFormat {
    pub fn from_u8(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Rgba),
            1 => Some(Self::Yuv420),
            2 => Some(Self::Nv12),
            3 => Some(Self::Yuyv),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraDevice {
    pub path: String,
    pub name: String,
    pub driver: String,
    pub is_virtual: bool,
    pub can_capture: bool,
    pub can_output: bool,
    pub accessible: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraDiagnostics {
    pub supported_os: bool,
    pub module_loaded: bool,
    pub virtual_device_ready: bool,
    pub recommended_device: Option<String>,
    pub setup_command: String,
    pub error: Option<String>,
    pub virtual_devices: Vec<CameraDevice>,
    pub physical_devices: Vec<CameraDevice>,
    pub backend: CameraBackend,
    pub can_auto_setup: bool,
    pub secure_boot_enabled: bool,
    pub setup_hint: Option<String>,
    pub pipewire_available: bool,
    pub obs_available: bool,
    pub exclusive_caps_ok: bool,
    pub distro_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraStatus {
    pub running: bool,
    pub test_pattern: bool,
    pub device_path: Option<String>,
    pub pixel_format: Option<PixelFormat>,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub frames_written: u64,
    pub frames_dropped: u64,
    pub last_write_us: u64,
    pub last_error: Option<String>,
    pub engine: String,
    pub sidecar: sidecar::SidecarTelemetry,
    pub diagnostics: CameraDiagnostics,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartConfig {
    pub device_path: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<u32>,
    pub test_pattern: Option<bool>,
    pub preferred_format: Option<PixelFormat>,
    pub use_sidecar: Option<bool>,
    pub input_device: Option<String>,
    pub synthetic_sidecar: Option<bool>,
    pub sidecar_settings: Option<sidecar::SidecarSettingsPayload>,
}

/// Abstract virtual camera output sink so platform drivers (Linux v4l2loopback,
/// PipeWire, Windows DirectShow/MediaFoundation, macOS CoreMediaIO) stay isolated
/// from frame scheduling and pixel format conversion.
pub trait FrameSink: Send {
    fn write_frame(&mut self, bytes: &[u8]) -> Result<(), String>;
    fn format(&self) -> PixelFormat;
    fn width(&self) -> u32;
    fn height(&self) -> u32;
    fn device_path(&self) -> &str;
}

struct PendingFrame {
    width: u32,
    height: u32,
    format: InputFrameFormat,
    data: Vec<u8>,
}

struct FrameMailbox {
    slot: Mutex<Option<PendingFrame>>,
    ready: Condvar,
    stopped: AtomicBool,
    dropped: AtomicU64,
}

impl FrameMailbox {
    fn new() -> Self {
        Self {
            slot: Mutex::new(None),
            ready: Condvar::new(),
            stopped: AtomicBool::new(false),
            dropped: AtomicU64::new(0),
        }
    }

    /// Drop-oldest latest-frame push: never queues stale frames or increases latency.
    fn push(&self, frame: PendingFrame) -> bool {
        if self.stopped.load(Ordering::Acquire) {
            return false;
        }
        let mut slot = self.slot.lock().expect("camera mailbox lock");
        if self.stopped.load(Ordering::Acquire) {
            return false;
        }
        if slot.replace(frame).is_some() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
        self.ready.notify_one();
        true
    }

    fn take_now(&self) -> Option<PendingFrame> {
        if self.stopped.load(Ordering::Acquire) {
            return None;
        }
        self.slot.lock().expect("camera mailbox lock").take()
    }

    fn wait_stop(&self, timeout: Duration) {
        if timeout.is_zero() || self.stopped.load(Ordering::Acquire) {
            return;
        }
        let slot = self.slot.lock().expect("camera mailbox lock");
        if self.stopped.load(Ordering::Acquire) || slot.is_some() {
            return;
        }
        let _ = self.ready.wait_timeout(slot, timeout);
    }

    fn take_blocking(&self, timeout: Duration) -> Option<PendingFrame> {
        let mut slot = self.slot.lock().expect("camera mailbox lock");
        loop {
            if self.stopped.load(Ordering::Acquire) {
                return None;
            }
            if let Some(frame) = slot.take() {
                return Some(frame);
            }
            let (guard, wait_result) = self
                .ready
                .wait_timeout(slot, timeout)
                .expect("camera mailbox wait");
            slot = guard;
            if wait_result.timed_out() {
                return slot.take();
            }
        }
    }

    fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        let mut slot = self.slot.lock().expect("camera mailbox lock");
        *slot = None;
        self.ready.notify_all();
    }
}

struct SessionStats {
    frames_written: AtomicU64,
    last_write_us: AtomicU64,
    last_error: Mutex<Option<String>>,
}

impl SessionStats {
    fn new() -> Self {
        Self {
            frames_written: AtomicU64::new(0),
            last_write_us: AtomicU64::new(0),
            last_error: Mutex::new(None),
        }
    }

    fn set_error(&self, message: String) {
        *self.last_error.lock().expect("camera error lock") = Some(message);
    }

    fn clear_error(&self) {
        *self.last_error.lock().expect("camera error lock") = None;
    }

    fn error(&self) -> Option<String> {
        self.last_error.lock().expect("camera error lock").clone()
    }
}

struct ActiveSession {
    device_path: String,
    pixel_format: PixelFormat,
    width: u32,
    height: u32,
    fps: u32,
    test_pattern: bool,
    mailbox: Arc<FrameMailbox>,
    stats: Arc<SessionStats>,
    worker: Option<JoinHandle<()>>,
}

impl ActiveSession {
    fn spawn(mut sink: Box<dyn FrameSink>, fps: u32, test_pattern: bool) -> Result<Self, Failure> {
        let device_path = sink.device_path().to_owned();
        let pixel_format = sink.format();
        let width = sink.width();
        let height = sink.height();
        let fps = fps.clamp(5, 60);
        let mailbox = Arc::new(FrameMailbox::new());
        let stats = Arc::new(SessionStats::new());

        let worker_mailbox = Arc::clone(&mailbox);
        let worker_stats = Arc::clone(&stats);
        let frame_interval = Duration::from_micros((1_000_000u64) / u64::from(fps));

        let worker = thread::Builder::new()
            .name("replika-vcam-writer".into())
            .spawn(move || {
                let out_len = frame_buffer_size(pixel_format, width, height);
                let mut yuv_buf = vec![0u8; out_len];
                let mut test_rgba = if test_pattern {
                    vec![0u8; (width as usize) * (height as usize) * 4]
                } else {
                    Vec::new()
                };
                let mut frame_index: u64 = 0;

                while !worker_mailbox.stopped.load(Ordering::Acquire) {
                    let tick_start = Instant::now();
                    let incoming = if test_pattern {
                        worker_mailbox.take_now()
                    } else {
                        worker_mailbox.take_blocking(frame_interval)
                    };

                    let converted = if let Some(frame) = incoming {
                        if frame.width != width || frame.height != height {
                            worker_stats.set_error(format!(
                                "Размер кадра {}×{} не совпадает с выходом {}×{}.",
                                frame.width, frame.height, width, height
                            ));
                            continue;
                        }
                        match (frame.format, pixel_format) {
                            (InputFrameFormat::Rgba, PixelFormat::Yuv420) => {
                                rgba_to_yuv420(&frame.data, width, height, &mut yuv_buf)
                            }
                            (InputFrameFormat::Rgba, PixelFormat::Nv12) => {
                                rgba_to_nv12(&frame.data, width, height, &mut yuv_buf)
                            }
                            (InputFrameFormat::Rgba, PixelFormat::Yuyv) => {
                                rgba_to_yuyv(&frame.data, width, height, &mut yuv_buf)
                            }
                            (InputFrameFormat::Yuv420, PixelFormat::Yuv420)
                            | (InputFrameFormat::Nv12, PixelFormat::Nv12)
                            | (InputFrameFormat::Yuyv, PixelFormat::Yuyv) => {
                                if frame.data.len() == yuv_buf.len() {
                                    yuv_buf.copy_from_slice(&frame.data);
                                    true
                                } else {
                                    false
                                }
                            }
                            (InputFrameFormat::Yuv420, PixelFormat::Nv12) => {
                                yuv420_to_nv12(&frame.data, width, height, &mut yuv_buf)
                            }
                            (InputFrameFormat::Nv12, PixelFormat::Yuv420) => {
                                nv12_to_yuv420(&frame.data, width, height, &mut yuv_buf)
                            }
                            (InputFrameFormat::Yuv420, PixelFormat::Yuyv) => {
                                yuv420_to_yuyv(&frame.data, width, height, &mut yuv_buf)
                            }
                            (InputFrameFormat::Nv12, PixelFormat::Yuyv) => {
                                nv12_to_yuyv(&frame.data, width, height, &mut yuv_buf)
                            }
                            (InputFrameFormat::Yuyv, PixelFormat::Yuv420) => {
                                yuyv_to_yuv420(&frame.data, width, height, &mut yuv_buf)
                            }
                            (InputFrameFormat::Yuyv, PixelFormat::Nv12) => {
                                yuyv_to_nv12(&frame.data, width, height, &mut yuv_buf)
                            }
                        }
                    } else if test_pattern {
                        generate_test_pattern_rgba(width, height, frame_index, &mut test_rgba);
                        match pixel_format {
                            PixelFormat::Yuv420 => {
                                rgba_to_yuv420(&test_rgba, width, height, &mut yuv_buf)
                            }
                            PixelFormat::Nv12 => {
                                rgba_to_nv12(&test_rgba, width, height, &mut yuv_buf)
                            }
                            PixelFormat::Yuyv => {
                                rgba_to_yuyv(&test_rgba, width, height, &mut yuv_buf)
                            }
                        }
                    } else {
                        continue;
                    };

                    if !converted {
                        worker_stats.set_error("Некорректный буфер видеокадра.".into());
                        continue;
                    }

                    let write_start = Instant::now();
                    match sink.write_frame(&yuv_buf) {
                        Ok(()) => {
                            let elapsed_us = write_start.elapsed().as_micros() as u64;
                            worker_stats.last_write_us.store(elapsed_us, Ordering::Relaxed);
                            worker_stats.frames_written.fetch_add(1, Ordering::Relaxed);
                            worker_stats.clear_error();
                            frame_index = frame_index.wrapping_add(1);
                        }
                        Err(err) => {
                            worker_stats.set_error(err);
                            thread::sleep(Duration::from_millis(50));
                        }
                    }

                    if test_pattern {
                        let spent = tick_start.elapsed();
                        if let Some(remaining) = frame_interval.checked_sub(spent) {
                            worker_mailbox.wait_stop(remaining);
                        }
                    }
                }
                // `sink` is dropped here, immediately releasing the device or SHM handle.
            })
            .map_err(|_| {
                Failure::new(
                    "camera-thread-failed",
                    "Не удалось запустить поток виртуальной камеры.",
                )
            })?;

        Ok(Self {
            device_path,
            pixel_format,
            width,
            height,
            fps,
            test_pattern,
            mailbox,
            stats,
            worker: Some(worker),
        })
    }

    fn stop(&mut self) {
        self.mailbox.stop();
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for ActiveSession {
    fn drop(&mut self) {
        self.stop();
    }
}

struct EphemeralBgStore {
    dir: Mutex<Option<PathBuf>>,
    path: Mutex<Option<PathBuf>>,
    counter: AtomicU64,
}

fn generate_ephemeral_nonce() -> u64 {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    use std::time::{SystemTime, UNIX_EPOCH};
    let mut h = RandomState::new().build_hasher();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    h.write_u128(nanos);
    h.write_u32(std::process::id());
    h.finish()
}

fn create_private_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        builder.create(path)
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(path)
    }
}

impl EphemeralBgStore {
    fn new() -> Self {
        Self {
            dir: Mutex::new(None),
            path: Mutex::new(None),
            counter: AtomicU64::new(1),
        }
    }

    fn ensure_private_dir(&self) -> Result<PathBuf, Failure> {
        let mut guard = self.dir.lock().expect("ephemeral bg dir lock");
        if let Some(existing) = guard.as_ref() {
            if existing.is_dir() && !existing.is_symlink() {
                return Ok(existing.clone());
            }
        }
        for _ in 0..8 {
            let candidate = std::env::temp_dir().join(format!(
                "replika-cam-bg-{}-{:016x}",
                std::process::id(),
                generate_ephemeral_nonce()
            ));
            if create_private_dir(&candidate).is_ok() {
                *guard = Some(candidate.clone());
                return Ok(candidate);
            }
        }
        Err(Failure::new(
            "camera-bg-dir-failed",
            "Не удалось создать защищённую временную папку для фонового изображения.",
        ))
    }

    fn current_dir(&self) -> Option<PathBuf> {
        self.dir.lock().expect("ephemeral bg dir lock").clone()
    }

    fn current_path(&self) -> Option<String> {
        self.path
            .lock()
            .expect("ephemeral bg lock")
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
    }

    fn store_image(&self, bytes: &[u8]) -> Result<String, Failure> {
        const MAX_BG_IMAGE_BYTES: usize = 10 * 1024 * 1024;
        if bytes.is_empty() || bytes.len() > MAX_BG_IMAGE_BYTES {
            return Err(Failure::new(
                "camera-bg-size-invalid",
                "Изображение фона должно быть не более 10 МБ.",
            ));
        }
        let ext = detect_image_extension(bytes).ok_or_else(|| {
            Failure::new(
                "camera-bg-format-invalid",
                "Поддерживаются только изображения PNG, JPEG или WebP.",
            )
        })?;
        let dir = self.ensure_private_dir()?;
        let seq = self.counter.fetch_add(1, Ordering::Relaxed);
        let file_path = dir.join(format!(
            "bg-{}-{:016x}.{}",
            seq,
            generate_ephemeral_nonce(),
            ext
        ));
        write_private_temp_file(&file_path, bytes).map_err(|_| {
            Failure::new(
                "camera-bg-write-failed",
                "Не удалось сохранить фоновое изображение во временный буфер.",
            )
        })?;
        let mut guard = self.path.lock().expect("ephemeral bg lock");
        if let Some(old) = guard.replace(file_path.clone()) {
            let _ = fs::remove_file(old);
        }
        Ok(file_path.to_string_lossy().into_owned())
    }

    fn clear_file(&self) {
        if let Some(old) = self.path.lock().expect("ephemeral bg lock").take() {
            let _ = fs::remove_file(old);
        }
    }

    fn clear_all(&self) {
        self.clear_file();
        if let Some(dir) = self.dir.lock().expect("ephemeral bg dir lock").take() {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

impl Drop for EphemeralBgStore {
    fn drop(&mut self) {
        self.clear_all();
    }
}

fn detect_image_extension(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("png");
    }
    if bytes.len() >= 3 && &bytes[..3] == b"\xff\xd8\xff" {
        return Some("jpg");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    None
}

fn write_private_temp_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    file.write_all(bytes)?;
    file.flush()?;
    Ok(())
}

#[derive(Clone)]
pub struct Host {
    lifecycle: Arc<Mutex<()>>,
    closed: Arc<AtomicBool>,
    setup_in_progress: Arc<AtomicBool>,
    session: Arc<Mutex<Option<ActiveSession>>>,
    sidecar_proc: Arc<Mutex<Option<sidecar::CameraWorkerProcess>>>,
    ephemeral_bg: Arc<EphemeralBgStore>,
    platform_dir: Arc<Mutex<Option<PathBuf>>>,
}

struct SetupGuard {
    flag: Arc<AtomicBool>,
}

impl Drop for SetupGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

impl Host {
    pub fn new() -> Self {
        Self {
            lifecycle: Arc::new(Mutex::new(())),
            closed: Arc::new(AtomicBool::new(false)),
            setup_in_progress: Arc::new(AtomicBool::new(false)),
            session: Arc::new(Mutex::new(None)),
            sidecar_proc: Arc::new(Mutex::new(None)),
            ephemeral_bg: Arc::new(EphemeralBgStore::new()),
            platform_dir: Arc::new(Mutex::new(None)),
        }
    }

    pub fn set_platform_dir(&self, dir: Option<PathBuf>) {
        if let Some(path) = dir {
            *self.platform_dir.lock().expect("camera platform_dir lock") = Some(path);
        }
    }

    fn effective_platform_dir(&self, explicit: Option<&Path>) -> Option<PathBuf> {
        explicit
            .map(Path::to_path_buf)
            .or_else(|| self.platform_dir.lock().expect("camera platform_dir lock").clone())
    }

    pub fn status(&self) -> CameraStatus {
        self.status_with_platform_dir(None)
    }

    pub fn status_with_platform_dir(&self, platform_dir: Option<&Path>) -> CameraStatus {
        let resolved_dir = self.effective_platform_dir(platform_dir);
        let active_device = self
            .session
            .lock()
            .expect("camera session lock")
            .as_ref()
            .map(|s| s.device_path.clone());
        let diagnostics = diagnose_for_active(active_device.as_deref());
        self.status_with_diagnostics(diagnostics, resolved_dir.as_deref())
    }

    fn current_engine_and_sidecar(
        &self,
        platform_dir: Option<&Path>,
    ) -> (String, sidecar::SidecarTelemetry) {
        let guard = self.sidecar_proc.lock().expect("camera sidecar lock");
        match guard.as_ref() {
            Some(proc_handle) => ("onnxSidecar".into(), proc_handle.telemetry()),
            None => (
                "webgl2".into(),
                sidecar::SidecarTelemetry::idle_for_resource_dir(platform_dir),
            ),
        }
    }

    fn status_with_diagnostics(
        &self,
        diagnostics: CameraDiagnostics,
        platform_dir: Option<&Path>,
    ) -> CameraStatus {
        let (engine, sidecar_telem) = self.current_engine_and_sidecar(platform_dir);
        let guard = self.session.lock().expect("camera session lock");
        match guard.as_ref() {
            Some(active) => CameraStatus {
                running: true,
                test_pattern: active.test_pattern,
                device_path: Some(active.device_path.clone()),
                pixel_format: Some(active.pixel_format),
                width: active.width,
                height: active.height,
                fps: active.fps,
                frames_written: active.stats.frames_written.load(Ordering::Relaxed),
                frames_dropped: active.mailbox.dropped.load(Ordering::Relaxed),
                last_write_us: active.stats.last_write_us.load(Ordering::Relaxed),
                last_error: active.stats.error().or_else(|| sidecar_telem.last_error.clone()),
                engine,
                sidecar: sidecar_telem,
                diagnostics,
            },
            None => CameraStatus {
                running: false,
                test_pattern: false,
                device_path: diagnostics.recommended_device.clone(),
                pixel_format: None,
                width: DEFAULT_WIDTH,
                height: DEFAULT_HEIGHT,
                fps: DEFAULT_FPS,
                frames_written: 0,
                frames_dropped: 0,
                last_write_us: 0,
                last_error: None,
                engine,
                sidecar: sidecar_telem,
                diagnostics,
            },
        }
    }

    pub fn setup_virtual_camera(&self, platform_dir: Option<&Path>) -> Result<CameraStatus, Failure> {
        let _setup_guard = {
            let _life = self.lifecycle.lock().expect("camera lifecycle lock");
            if self.closed.load(Ordering::Acquire) {
                return Err(Failure::new(
                    "vcam-closing",
                    "Приложение завершает работу.",
                ));
            }
            if self.setup_in_progress.swap(true, Ordering::AcqRel) {
                return Err(Failure::new(
                    "vcam-setup-in-progress",
                    "Настройка виртуальной камеры уже выполняется.",
                ));
            }
            let existing_worker = self.sidecar_proc.lock().expect("camera sidecar lock").take();
            if let Some(mut worker) = existing_worker {
                worker.stop();
            }
            // Release any open virtual camera handle before reloading drivers/modules,
            // then drop `lifecycle` so `camera_stop` / `Host::close` never block on `pkexec`.
            let existing = self.session.lock().expect("camera session lock").take();
            if let Some(mut session) = existing {
                session.stop();
            }
            SetupGuard {
                flag: Arc::clone(&self.setup_in_progress),
            }
        };
        let resolved_dir = self.effective_platform_dir(platform_dir);
        let diagnostics = run_platform_setup(resolved_dir.as_deref())?;
        Ok(self.status_with_diagnostics(diagnostics, resolved_dir.as_deref()))
    }

    #[allow(dead_code)]
    pub fn start(&self, config: StartConfig) -> Result<CameraStatus, Failure> {
        self.start_with_platform_dir(config, None)
    }

    pub fn start_with_platform_dir(
        &self,
        config: StartConfig,
        platform_dir: Option<&Path>,
    ) -> Result<CameraStatus, Failure> {
        let _life = self.lifecycle.lock().expect("camera lifecycle lock");
        if self.closed.load(Ordering::Acquire) {
            return Err(Failure::new(
                "vcam-closing",
                "Приложение завершает работу.",
            ));
        }
        if self.setup_in_progress.load(Ordering::Acquire) {
            return Err(Failure::new(
                "vcam-setup-in-progress",
                "Дождитесь завершения настройки виртуальной камеры.",
            ));
        }

        let width = validate_dimension(config.width.unwrap_or(DEFAULT_WIDTH), 320, 1920)?;
        let height = validate_dimension(config.height.unwrap_or(DEFAULT_HEIGHT), 180, 1080)?;
        let fps = config.fps.unwrap_or(DEFAULT_FPS).clamp(10, 60);
        let test_pattern = config.test_pattern.unwrap_or(false);
        let use_sidecar = config.use_sidecar.unwrap_or(false);

        let diagnostics = diagnose();
        let target_path = match config.device_path.filter(|s| !s.trim().is_empty()) {
            Some(path) => {
                if cfg!(target_os = "linux") {
                    validate_video_device_path(&path)?
                } else {
                    path.trim().to_owned()
                }
            }
            None => diagnostics.recommended_device.clone().ok_or_else(|| {
                let message = diagnostics.error.clone().unwrap_or_else(|| {
                    "Виртуальная камера не найдена. Выполните настройку драйвера."
                        .into()
                });
                Failure::new("vcam-unavailable", message)
            })?,
        };

        // Stop any existing sidecar and session first so physical and virtual descriptors
        // are cleanly released before reopening.
        let existing_worker = self.sidecar_proc.lock().expect("camera sidecar lock").take();
        if let Some(mut worker) = existing_worker {
            worker.stop();
        }
        let existing = self.session.lock().expect("camera session lock").take();
        if let Some(mut session) = existing {
            session.stop();
        }

        let sink = open_platform_sink(&target_path, width, height, fps, config.preferred_format)?;
        let mut active = ActiveSession::spawn(sink, fps, test_pattern)?;

        let resolved_dir = self.effective_platform_dir(platform_dir);
        if use_sidecar {
            let mut settings = config.sidecar_settings.unwrap_or_default();
            // Never accept client-supplied filesystem paths; inject only our server-managed temp image.
            settings.background_image_path = if settings.background_mode.as_deref() == Some("image")
            {
                Some(self.ephemeral_bg.current_path().unwrap_or_default())
            } else {
                None
            };
            let allowed_bg_dir = self.ephemeral_bg.ensure_private_dir()?;
            let mailbox = Arc::clone(&active.mailbox);
            match sidecar::CameraWorkerProcess::spawn(
                resolved_dir.as_deref(),
                Some(allowed_bg_dir.as_path()),
                config.input_device.as_deref(),
                width,
                height,
                fps,
                config.synthetic_sidecar.unwrap_or(false),
                &settings,
                move |pkt| {
                    if let Ok(frame) = parse_frame_packet(pkt) {
                        let _ = mailbox.push(frame);
                    }
                },
            ) {
                Ok(worker) => {
                    *self.sidecar_proc.lock().expect("camera sidecar lock") = Some(worker);
                }
                Err(err) => {
                    active.stop();
                    return Err(err);
                }
            }
        }

        *self.session.lock().expect("camera session lock") = Some(active);
        Ok(self.status_with_platform_dir(resolved_dir.as_deref()))
    }

    pub fn configure_sidecar(
        &self,
        mut settings: sidecar::SidecarSettingsPayload,
    ) -> Result<sidecar::SidecarTelemetry, Failure> {
        settings.background_image_path = if settings.background_mode.as_deref() == Some("image") {
            Some(self.ephemeral_bg.current_path().unwrap_or_default())
        } else {
            None
        };
        let guard = self.sidecar_proc.lock().expect("camera sidecar lock");
        let Some(worker) = guard.as_ref() else {
            let dir = self.effective_platform_dir(None);
            return Ok(sidecar::SidecarTelemetry::idle_for_resource_dir(
                dir.as_deref(),
            ));
        };
        worker.configure(&settings)?;
        Ok(worker.telemetry())
    }

    pub fn set_background_image(&self, bytes: &[u8]) -> Result<bool, Failure> {
        let saved_path = self.ephemeral_bg.store_image(bytes)?;
        let guard = self.sidecar_proc.lock().expect("camera sidecar lock");
        if let Some(worker) = guard.as_ref() {
            let _ = worker.configure(&sidecar::SidecarSettingsPayload {
                background_mode: Some("image".into()),
                background_image_path: Some(saved_path),
                ..Default::default()
            });
        }
        Ok(true)
    }

    pub fn clear_background_image(&self) {
        // Remove only the file while keeping the 0o700 directory alive for REPLIKA_CAMERA_BG_DIR
        // so re-uploading a new background inside an active sidecar session works seamlessly.
        self.ephemeral_bg.clear_file();
        let guard = self.sidecar_proc.lock().expect("camera sidecar lock");
        if let Some(worker) = guard.as_ref() {
            let _ = worker.configure(&sidecar::SidecarSettingsPayload {
                background_image_path: Some(String::new()),
                ..Default::default()
            });
        }
    }

    pub fn sidecar_preview_rgba(&self) -> Option<Vec<u8>> {
        self.sidecar_proc
            .lock()
            .expect("camera sidecar lock")
            .as_ref()
            .and_then(|worker| worker.latest_preview_rgba())
    }

    #[cfg(test)]
    fn start_with_sink(
        &self,
        sink: Box<dyn FrameSink>,
        fps: u32,
        test_pattern: bool,
    ) -> Result<(), Failure> {
        let _life = self.lifecycle.lock().expect("camera lifecycle lock");
        if self.closed.load(Ordering::Acquire) {
            return Err(Failure::new("vcam-closing", "Приложение завершает работу."));
        }
        let existing = self.session.lock().expect("camera session lock").take();
        if let Some(mut session) = existing {
            session.stop();
        }
        let active = ActiveSession::spawn(sink, fps, test_pattern)?;
        *self.session.lock().expect("camera session lock") = Some(active);
        Ok(())
    }

    pub fn push_raw_packet(&self, packet: &[u8]) -> Result<(), Failure> {
        let frame = parse_frame_packet(packet)?;
        let guard = self.session.lock().expect("camera session lock");
        let active = guard.as_ref().ok_or_else(|| {
            Failure::new("vcam-not-running", "Виртуальная камера не запущена.")
        })?;
        if !active.mailbox.push(frame) {
            return Err(Failure::new(
                "vcam-stopping",
                "Виртуальная камера останавливается.",
            ));
        }
        Ok(())
    }

    pub fn push_base64_frame(
        &self,
        width: u32,
        height: u32,
        format: InputFrameFormat,
        data_base64: &str,
    ) -> Result<(), Failure> {
        let data = STANDARD
            .decode(data_base64)
            .map_err(|_| Failure::new("invalid-frame", "Некорректные данные кадра."))?;
        validate_frame_len(width, height, format, data.len())?;
        let guard = self.session.lock().expect("camera session lock");
        let active = guard.as_ref().ok_or_else(|| {
            Failure::new("vcam-not-running", "Виртуальная камера не запущена.")
        })?;
        if !active.mailbox.push(PendingFrame {
            width,
            height,
            format,
            data,
        }) {
            return Err(Failure::new(
                "vcam-stopping",
                "Виртуальная камера останавливается.",
            ));
        }
        Ok(())
    }

    pub fn stop(&self) -> CameraStatus {
        let _life = self.lifecycle.lock().expect("camera lifecycle lock");
        let existing_worker = self.sidecar_proc.lock().expect("camera sidecar lock").take();
        if let Some(mut worker) = existing_worker {
            worker.stop();
        }
        let existing = self.session.lock().expect("camera session lock").take();
        if let Some(mut session) = existing {
            session.stop();
        }
        self.status()
    }

    pub fn close(&self) {
        let _life = self.lifecycle.lock().expect("camera lifecycle lock");
        self.closed.store(true, Ordering::Release);
        let existing_worker = self.sidecar_proc.lock().expect("camera sidecar lock").take();
        if let Some(mut worker) = existing_worker {
            worker.stop();
        }
        let existing = self.session.lock().expect("camera session lock").take();
        if let Some(mut session) = existing {
            session.stop();
        }
        self.ephemeral_bg.clear_all();
    }
}

fn validate_dimension(value: u32, min: u32, max: u32) -> Result<u32, Failure> {
    if value < min || value > max || value % 2 != 0 {
        return Err(Failure::new(
            "invalid-resolution",
            "Разрешение виртуальной камеры должно быть чётным и в допустимых пределах.",
        ));
    }
    Ok(value)
}

fn validate_video_device_path(path: &str) -> Result<String, Failure> {
    let trimmed = path.trim();
    let Some(suffix) = trimmed.strip_prefix("/dev/video") else {
        return Err(Failure::new(
            "invalid-device",
            "Путь устройства должен иметь вид /dev/videoN.",
        ));
    };
    if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Failure::new(
            "invalid-device",
            "Путь устройства должен иметь вид /dev/videoN.",
        ));
    }
    Ok(trimmed.to_owned())
}

fn validate_frame_len(
    width: u32,
    height: u32,
    format: InputFrameFormat,
    len: usize,
) -> Result<(), Failure> {
    let expected = match format {
        InputFrameFormat::Rgba => checked_rgba_buffer_size(width, height),
        InputFrameFormat::Yuv420 | InputFrameFormat::Nv12 => checked_yuv_buffer_size(width, height),
        InputFrameFormat::Yuyv => checked_yuyv_buffer_size(width, height),
    };
    if expected != Some(len) {
        return Err(Failure::new(
            "invalid-frame-size",
            "Размер буфера кадра не соответствует разрешению и формату.",
        ));
    }
    Ok(())
}

/// Binary packet format sent from WebView via Tauri raw IPC:
/// - bytes 0..4: magic `0x52504B46` ("RPKF", little-endian u32)
/// - bytes 4..8: width (little-endian u32)
/// - bytes 8..12: height (little-endian u32)
/// - byte 12: InputFrameFormat (0 = RGBA, 1 = YUV420, 2 = NV12)
/// - bytes 13..16: reserved (0)
/// - bytes 16..: raw pixel payload
fn parse_frame_packet(packet: &[u8]) -> Result<PendingFrame, Failure> {
    if packet.len() < FRAME_PACKET_HEADER_LEN {
        return Err(Failure::new(
            "invalid-frame",
            "Слишком короткий пакет видеокадра.",
        ));
    }
    let magic = u32::from_le_bytes([packet[0], packet[1], packet[2], packet[3]]);
    if magic != FRAME_PACKET_MAGIC {
        return Err(Failure::new(
            "invalid-frame",
            "Неизвестный заголовок видеокадра.",
        ));
    }
    let width = u32::from_le_bytes([packet[4], packet[5], packet[6], packet[7]]);
    let height = u32::from_le_bytes([packet[8], packet[9], packet[10], packet[11]]);
    let format = InputFrameFormat::from_u8(packet[12]).ok_or_else(|| {
        Failure::new("invalid-frame-format", "Неподдерживаемый формат пикселей.")
    })?;
    let payload = &packet[FRAME_PACKET_HEADER_LEN..];
    validate_frame_len(width, height, format, payload.len())?;
    Ok(PendingFrame {
        width,
        height,
        format,
        data: payload.to_vec(),
    })
}

pub fn checked_rgba_buffer_size(width: u32, height: u32) -> Option<usize> {
    if width == 0 || height == 0 || width % 2 != 0 || height % 2 != 0 {
        return None;
    }
    (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(4)
}

pub fn checked_yuv_buffer_size(width: u32, height: u32) -> Option<usize> {
    if width == 0 || height == 0 || width % 2 != 0 || height % 2 != 0 {
        return None;
    }
    let y_size = (width as usize).checked_mul(height as usize)?;
    y_size.checked_add(y_size / 2)
}

pub fn yuv_buffer_size(width: u32, height: u32) -> usize {
    let y_size = (width as usize) * (height as usize);
    y_size + (y_size / 2)
}

pub fn checked_yuyv_buffer_size(width: u32, height: u32) -> Option<usize> {
    if width == 0 || height == 0 || width % 2 != 0 || height % 2 != 0 {
        return None;
    }
    (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(2)
}

pub fn yuyv_buffer_size(width: u32, height: u32) -> usize {
    (width as usize) * (height as usize) * 2
}

pub fn frame_buffer_size(format: PixelFormat, width: u32, height: u32) -> usize {
    match format {
        PixelFormat::Yuv420 | PixelFormat::Nv12 => yuv_buffer_size(width, height),
        PixelFormat::Yuyv => yuyv_buffer_size(width, height),
    }
}

/// Fast BT.601 studio-range RGBA -> YUYV (YUY2 4:2:2 packed `Y0 U Y1 V`) conversion.
pub fn rgba_to_yuyv(rgba: &[u8], width: u32, height: u32, out: &mut [u8]) -> bool {
    let w = width as usize;
    let h = height as usize;
    if w == 0
        || h == 0
        || w % 2 != 0
        || h % 2 != 0
        || rgba.len() != w * h * 4
        || out.len() != yuyv_buffer_size(width, height)
    {
        return false;
    }

    for row in 0..h {
        let row_rgba = row * w * 4;
        let row_yuyv = row * w * 2;
        for col in (0..w).step_by(2) {
            let idx0 = row_rgba + col * 4;
            let idx1 = idx0 + 4;
            let r0 = i32::from(rgba[idx0]);
            let g0 = i32::from(rgba[idx0 + 1]);
            let b0 = i32::from(rgba[idx0 + 2]);
            let r1 = i32::from(rgba[idx1]);
            let g1 = i32::from(rgba[idx1 + 1]);
            let b1 = i32::from(rgba[idx1 + 2]);

            let y0 = ((66 * r0 + 129 * g0 + 25 * b0 + 128) >> 8) + 16;
            let y1 = ((66 * r1 + 129 * g1 + 25 * b1 + 128) >> 8) + 16;
            let r_avg = (r0 + r1) >> 1;
            let g_avg = (g0 + g1) >> 1;
            let b_avg = (b0 + b1) >> 1;
            let u = ((-38 * r_avg - 74 * g_avg + 112 * b_avg + 128) >> 8) + 128;
            let v = ((112 * r_avg - 94 * g_avg - 18 * b_avg + 128) >> 8) + 128;

            let dst = row_yuyv + col * 2;
            out[dst] = y0.clamp(0, 255) as u8;
            out[dst + 1] = u.clamp(0, 255) as u8;
            out[dst + 2] = y1.clamp(0, 255) as u8;
            out[dst + 3] = v.clamp(0, 255) as u8;
        }
    }
    true
}

/// Fast BT.601 studio-range RGBA -> YUV420 planar (I420 / YU12) conversion.
pub fn rgba_to_yuv420(rgba: &[u8], width: u32, height: u32, out: &mut [u8]) -> bool {
    let w = width as usize;
    let h = height as usize;
    if w % 2 != 0
        || h % 2 != 0
        || rgba.len() != w * h * 4
        || out.len() != yuv_buffer_size(width, height)
    {
        return false;
    }
    let y_len = w * h;
    let uv_len = y_len / 4;
    let (y_plane, uv_planes) = out.split_at_mut(y_len);
    let (u_plane, v_plane) = uv_planes.split_at_mut(uv_len);

    for row in 0..h {
        let row_rgba = row * w * 4;
        let row_y = row * w;
        for col in 0..w {
            let idx = row_rgba + col * 4;
            let r = i32::from(rgba[idx]);
            let g = i32::from(rgba[idx + 1]);
            let b = i32::from(rgba[idx + 2]);
            let y = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
            y_plane[row_y + col] = y.clamp(0, 255) as u8;
        }
    }

    let half_w = w / 2;
    for row in (0..h).step_by(2) {
        let r0 = row * w * 4;
        let r1 = (row + 1) * w * 4;
        let uv_row = (row / 2) * half_w;
        for col in (0..w).step_by(2) {
            let c0 = col * 4;
            let c1 = (col + 1) * 4;
            let r = (i32::from(rgba[r0 + c0])
                + i32::from(rgba[r0 + c1])
                + i32::from(rgba[r1 + c0])
                + i32::from(rgba[r1 + c1]))
                >> 2;
            let g = (i32::from(rgba[r0 + c0 + 1])
                + i32::from(rgba[r0 + c1 + 1])
                + i32::from(rgba[r1 + c0 + 1])
                + i32::from(rgba[r1 + c1 + 1]))
                >> 2;
            let b = (i32::from(rgba[r0 + c0 + 2])
                + i32::from(rgba[r0 + c1 + 2])
                + i32::from(rgba[r1 + c0 + 2])
                + i32::from(rgba[r1 + c1 + 2]))
                >> 2;
            let u = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
            let v = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
            let uv_idx = uv_row + (col / 2);
            u_plane[uv_idx] = u.clamp(0, 255) as u8;
            v_plane[uv_idx] = v.clamp(0, 255) as u8;
        }
    }
    true
}

/// Fast BT.601 studio-range RGBA -> NV12 semi-planar conversion.
pub fn rgba_to_nv12(rgba: &[u8], width: u32, height: u32, out: &mut [u8]) -> bool {
    let w = width as usize;
    let h = height as usize;
    if w % 2 != 0
        || h % 2 != 0
        || rgba.len() != w * h * 4
        || out.len() != yuv_buffer_size(width, height)
    {
        return false;
    }
    let y_len = w * h;
    let (y_plane, uv_plane) = out.split_at_mut(y_len);

    for row in 0..h {
        let row_rgba = row * w * 4;
        let row_y = row * w;
        for col in 0..w {
            let idx = row_rgba + col * 4;
            let r = i32::from(rgba[idx]);
            let g = i32::from(rgba[idx + 1]);
            let b = i32::from(rgba[idx + 2]);
            let y = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
            y_plane[row_y + col] = y.clamp(0, 255) as u8;
        }
    }

    for row in (0..h).step_by(2) {
        let r0 = row * w * 4;
        let r1 = (row + 1) * w * 4;
        let uv_row = (row / 2) * w;
        for col in (0..w).step_by(2) {
            let c0 = col * 4;
            let c1 = (col + 1) * 4;
            let r = (i32::from(rgba[r0 + c0])
                + i32::from(rgba[r0 + c1])
                + i32::from(rgba[r1 + c0])
                + i32::from(rgba[r1 + c1]))
                >> 2;
            let g = (i32::from(rgba[r0 + c0 + 1])
                + i32::from(rgba[r0 + c1 + 1])
                + i32::from(rgba[r1 + c0 + 1])
                + i32::from(rgba[r1 + c1 + 1]))
                >> 2;
            let b = (i32::from(rgba[r0 + c0 + 2])
                + i32::from(rgba[r0 + c1 + 2])
                + i32::from(rgba[r1 + c0 + 2])
                + i32::from(rgba[r1 + c1 + 2]))
                >> 2;
            let u = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
            let v = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
            let uv_idx = uv_row + col;
            uv_plane[uv_idx] = u.clamp(0, 255) as u8;
            uv_plane[uv_idx + 1] = v.clamp(0, 255) as u8;
        }
    }
    true
}

fn yuv420_to_nv12(src: &[u8], width: u32, height: u32, dst: &mut [u8]) -> bool {
    let expected = yuv_buffer_size(width, height);
    if src.len() != expected || dst.len() != expected {
        return false;
    }
    let y_len = (width as usize) * (height as usize);
    let uv_len = y_len / 4;
    dst[..y_len].copy_from_slice(&src[..y_len]);
    let u_src = &src[y_len..y_len + uv_len];
    let v_src = &src[y_len + uv_len..];
    let uv_dst = &mut dst[y_len..];
    for i in 0..uv_len {
        uv_dst[i * 2] = u_src[i];
        uv_dst[i * 2 + 1] = v_src[i];
    }
    true
}

fn nv12_to_yuv420(src: &[u8], width: u32, height: u32, dst: &mut [u8]) -> bool {
    let expected = yuv_buffer_size(width, height);
    if src.len() != expected || dst.len() != expected {
        return false;
    }
    let y_len = (width as usize) * (height as usize);
    let uv_len = y_len / 4;
    dst[..y_len].copy_from_slice(&src[..y_len]);
    let uv_src = &src[y_len..];
    let (u_dst, v_dst) = dst[y_len..].split_at_mut(uv_len);
    for i in 0..uv_len {
        u_dst[i] = uv_src[i * 2];
        v_dst[i] = uv_src[i * 2 + 1];
    }
    true
}

fn yuv420_to_yuyv(src: &[u8], width: u32, height: u32, dst: &mut [u8]) -> bool {
    let w = width as usize;
    let h = height as usize;
    if src.len() != yuv_buffer_size(width, height) || dst.len() != yuyv_buffer_size(width, height) {
        return false;
    }
    let y_len = w * h;
    let uv_len = y_len / 4;
    let y_plane = &src[..y_len];
    let u_plane = &src[y_len..y_len + uv_len];
    let v_plane = &src[y_len + uv_len..];
    let half_w = w / 2;
    for row in 0..h {
        let row_y = row * w;
        let row_uv = (row / 2) * half_w;
        let row_dst = row * w * 2;
        for col in (0..w).step_by(2) {
            let uv_idx = row_uv + col / 2;
            let out_idx = row_dst + col * 2;
            dst[out_idx] = y_plane[row_y + col];
            dst[out_idx + 1] = u_plane[uv_idx];
            dst[out_idx + 2] = y_plane[row_y + col + 1];
            dst[out_idx + 3] = v_plane[uv_idx];
        }
    }
    true
}

fn nv12_to_yuyv(src: &[u8], width: u32, height: u32, dst: &mut [u8]) -> bool {
    let w = width as usize;
    let h = height as usize;
    if src.len() != yuv_buffer_size(width, height) || dst.len() != yuyv_buffer_size(width, height) {
        return false;
    }
    let y_len = w * h;
    let y_plane = &src[..y_len];
    let uv_plane = &src[y_len..];
    for row in 0..h {
        let row_y = row * w;
        let row_uv = (row / 2) * w;
        let row_dst = row * w * 2;
        for col in (0..w).step_by(2) {
            let out_idx = row_dst + col * 2;
            dst[out_idx] = y_plane[row_y + col];
            dst[out_idx + 1] = uv_plane[row_uv + col];
            dst[out_idx + 2] = y_plane[row_y + col + 1];
            dst[out_idx + 3] = uv_plane[row_uv + col + 1];
        }
    }
    true
}

fn yuyv_to_yuv420(src: &[u8], width: u32, height: u32, dst: &mut [u8]) -> bool {
    let w = width as usize;
    let h = height as usize;
    if src.len() != yuyv_buffer_size(width, height) || dst.len() != yuv_buffer_size(width, height) {
        return false;
    }
    let y_len = w * h;
    let uv_len = y_len / 4;
    let (y_plane, uv_planes) = dst.split_at_mut(y_len);
    let (u_plane, v_plane) = uv_planes.split_at_mut(uv_len);
    let half_w = w / 2;
    for row in 0..h {
        let row_src = row * w * 2;
        let row_y = row * w;
        for col in (0..w).step_by(2) {
            let s_idx = row_src + col * 2;
            y_plane[row_y + col] = src[s_idx];
            y_plane[row_y + col + 1] = src[s_idx + 2];
        }
    }
    for row in (0..h).step_by(2) {
        let r0 = row * w * 2;
        let r1 = (row + 1) * w * 2;
        let uv_row = (row / 2) * half_w;
        for col in (0..w).step_by(2) {
            let s0 = r0 + col * 2;
            let s1 = r1 + col * 2;
            let uv_idx = uv_row + col / 2;
            u_plane[uv_idx] = ((u16::from(src[s0 + 1]) + u16::from(src[s1 + 1])) / 2) as u8;
            v_plane[uv_idx] = ((u16::from(src[s0 + 3]) + u16::from(src[s1 + 3])) / 2) as u8;
        }
    }
    true
}

fn yuyv_to_nv12(src: &[u8], width: u32, height: u32, dst: &mut [u8]) -> bool {
    let w = width as usize;
    let h = height as usize;
    if src.len() != yuyv_buffer_size(width, height) || dst.len() != yuv_buffer_size(width, height) {
        return false;
    }
    let y_len = w * h;
    let (y_plane, uv_plane) = dst.split_at_mut(y_len);
    for row in 0..h {
        let row_src = row * w * 2;
        let row_y = row * w;
        for col in (0..w).step_by(2) {
            let s_idx = row_src + col * 2;
            y_plane[row_y + col] = src[s_idx];
            y_plane[row_y + col + 1] = src[s_idx + 2];
        }
    }
    for row in (0..h).step_by(2) {
        let r0 = row * w * 2;
        let r1 = (row + 1) * w * 2;
        let uv_row = (row / 2) * w;
        for col in (0..w).step_by(2) {
            let s0 = r0 + col * 2;
            let s1 = r1 + col * 2;
            uv_plane[uv_row + col] = ((u16::from(src[s0 + 1]) + u16::from(src[s1 + 1])) / 2) as u8;
            uv_plane[uv_row + col + 1] =
                ((u16::from(src[s0 + 3]) + u16::from(src[s1 + 3])) / 2) as u8;
        }
    }
    true
}

/// Generates a smooth 30 fps studio test card (dark slate backdrop + subtle moving indicator bar)
/// for Stage 1 verification without needing a physical webcam.
fn generate_test_pattern_rgba(width: u32, height: u32, frame_index: u64, out: &mut [u8]) {
    let w = width as usize;
    let h = height as usize;
    if out.len() != w * h * 4 {
        return;
    }
    let bar_x = ((frame_index * 8) as usize) % w;
    let bar_width = (w / 16).max(24);
    for row in 0..h {
        let row_offset = row * w * 4;
        let v_grad = ((row * 36) / h) as u8;
        let is_band = row > h * 4 / 5 && row < h * 4 / 5 + 10;
        for col in 0..w {
            let idx = row_offset + col * 4;
            let h_grad = ((col * 28) / w) as u8;
            let in_bar = is_band && col >= bar_x && col < bar_x + bar_width;
            if in_bar {
                out[idx] = 110;
                out[idx + 1] = 190;
                out[idx + 2] = 255;
            } else {
                out[idx] = 22u8.saturating_add(h_grad / 2);
                out[idx + 1] = 26u8.saturating_add(v_grad / 2);
                out[idx + 2] = 36u8.saturating_add(v_grad);
            }
            out[idx + 3] = 255;
        }
    }
}

pub fn diagnose() -> CameraDiagnostics {
    diagnose_for_active(None)
}

fn diagnose_for_active(active_device: Option<&str>) -> CameraDiagnostics {
    #[cfg(target_os = "linux")]
    {
        linux_v4l2::diagnose_with_active(active_device)
    }
    #[cfg(target_os = "windows")]
    {
        let _ = active_device;
        windows::diagnose()
    }
    #[cfg(target_os = "macos")]
    {
        let _ = active_device;
        macos::diagnose()
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        let _ = active_device;
        CameraDiagnostics {
            supported_os: false,
            module_loaded: false,
            virtual_device_ready: false,
            recommended_device: None,
            setup_command: MODPROBE_COMMAND.into(),
            error: Some("Виртуальная камера не поддерживается на данной ОС.".into()),
            virtual_devices: Vec::new(),
            physical_devices: Vec::new(),
            backend: CameraBackend::Unsupported,
            can_auto_setup: false,
            secure_boot_enabled: false,
            setup_hint: None,
            pipewire_available: false,
            obs_available: false,
            exclusive_caps_ok: false,
            distro_id: None,
        }
    }
}

fn run_platform_setup(platform_dir: Option<&Path>) -> Result<CameraDiagnostics, Failure> {
    #[cfg(target_os = "linux")]
    {
        linux_v4l2::run_one_click_setup(platform_dir)
    }
    #[cfg(target_os = "windows")]
    {
        windows::run_one_click_setup(platform_dir)
    }
    #[cfg(target_os = "macos")]
    {
        macos::run_one_click_setup(platform_dir)
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        let _ = platform_dir;
        Err(Failure::new(
            "vcam-unsupported-os",
            "Автоматическая настройка виртуальной камеры не поддерживается на данной ОС.",
        ))
    }
}

fn open_platform_sink(
    path: &str,
    width: u32,
    height: u32,
    fps: u32,
    preferred_format: Option<PixelFormat>,
) -> Result<Box<dyn FrameSink>, Failure> {
    #[cfg(target_os = "linux")]
    {
        let sink = linux_v4l2::V4l2Sink::open_with_format(path, width, height, fps, preferred_format)?;
        Ok(Box::new(sink))
    }
    #[cfg(target_os = "windows")]
    {
        let _ = preferred_format;
        if path == obs_vcam::OBS_WIN_SHM_NAME {
            let sink = obs_vcam::windows_bridge::ObsWindowsSharedQueueSink::open(width, height, fps)?;
            return Ok(Box::new(sink));
        }
        let sink = windows::WindowsSharedMemorySink::open(width, height, fps)?;
        Ok(Box::new(sink))
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (path, preferred_format);
        let sink = macos::MacOsSharedMemorySink::open(width, height, fps)?;
        Ok(Box::new(sink))
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        let _ = (path, width, height, fps, preferred_format);
        Err(Failure::new(
            "vcam-unsupported-os",
            "Виртуальная камера не поддерживается на данной ОС.",
        ))
    }
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) static LIVE_V4L2_TEST_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;

    struct MockSink {
        path: String,
        width: u32,
        height: u32,
        format: PixelFormat,
        written: Arc<AtomicU64>,
        dropped: Arc<AtomicBool>,
    }

    impl Drop for MockSink {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::Release);
        }
    }

    impl FrameSink for MockSink {
        fn write_frame(&mut self, bytes: &[u8]) -> Result<(), String> {
            assert_eq!(bytes.len(), frame_buffer_size(self.format, self.width, self.height));
            self.written.fetch_add(1, Ordering::Relaxed);
            Ok(())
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

    #[test]
    fn converts_rgba_to_yuv420_and_nv12_with_expected_dimensions() {
        let width = 4u32;
        let height = 4u32;
        let mut rgba = vec![0u8; (width * height * 4) as usize];
        // Fill with pure white (255, 255, 255, 255)
        for px in rgba.chunks_exact_mut(4) {
            px.copy_from_slice(&[255, 255, 255, 255]);
        }

        let mut yuv420 = vec![0u8; yuv_buffer_size(width, height)];
        assert!(rgba_to_yuv420(&rgba, width, height, &mut yuv420));
        assert_eq!(yuv420.len(), 24);
        assert!(yuv420[..16].iter().all(|&y| y == 235));
        assert!(yuv420[16..].iter().all(|&uv| uv == 128));

        let mut nv12 = vec![0u8; yuv_buffer_size(width, height)];
        assert!(rgba_to_nv12(&rgba, width, height, &mut nv12));
        assert_eq!(nv12.len(), 24);
        assert!(nv12[..16].iter().all(|&y| y == 235));
        assert!(nv12[16..].iter().all(|&uv| uv == 128));

        let mut yuyv = vec![0u8; yuyv_buffer_size(width, height)];
        assert!(rgba_to_yuyv(&rgba, width, height, &mut yuyv));
        assert_eq!(yuyv.len(), 32);
        for macro_px in yuyv.chunks_exact(4) {
            assert_eq!(macro_px, &[235, 128, 235, 128]);
        }
    }

    #[test]
    fn streams_yuyv_frames_through_active_session_and_cleans_ephemeral_bg() {
        let host = Host::new();
        let png_stub = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        assert!(host.set_background_image(png_stub).unwrap());
        let saved_path = host
            .ephemeral_bg
            .current_path()
            .expect("ephemeral bg path stored");
        assert!(Path::new(&saved_path).is_file());

        let written = Arc::new(AtomicU64::new(0));
        let dropped = Arc::new(AtomicBool::new(false));
        let sink = Box::new(MockSink {
            path: "/dev/video10".into(),
            width: 8,
            height: 4,
            format: PixelFormat::Yuyv,
            written: Arc::clone(&written),
            dropped: Arc::clone(&dropped),
        });
        host.start_with_sink(sink, 30, true).expect("start yuyv");
        let deadline = Instant::now() + Duration::from_secs(1);
        while written.load(Ordering::Relaxed) == 0 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(written.load(Ordering::Relaxed) >= 1);

        let saved_dir = host.ephemeral_bg.current_dir().expect("private dir stored");
        assert!(saved_dir.is_dir());

        // Clearing the background file keeps the 0o700 dir alive so re-upload succeeds in-session.
        host.clear_background_image();
        assert!(!Path::new(&saved_path).exists());
        assert!(saved_dir.is_dir());
        assert!(host.ephemeral_bg.current_path().is_none());

        assert!(host.set_background_image(png_stub).unwrap());
        let saved_path2 = host
            .ephemeral_bg
            .current_path()
            .expect("second ephemeral bg path stored");
        assert!(Path::new(&saved_path2).is_file());
        assert_eq!(
            host.ephemeral_bg.current_dir().as_ref(),
            Some(&saved_dir),
            "re-uploading background image must reuse the same private directory"
        );

        host.close();
        assert!(dropped.load(Ordering::Acquire));
        assert!(
            !Path::new(&saved_path2).exists(),
            "ephemeral background file must be deleted on close()"
        );
        assert!(
            !saved_dir.exists(),
            "private ephemeral background dir must be removed on close()"
        );
    }

    #[test]
    fn streams_onnx_sidecar_frames_end_to_end_into_yuyv_mock_sink() {
        if sidecar::resolve_python_binary().is_none()
            || sidecar::resolve_camera_worker_script(None).is_none()
        {
            return;
        }
        let host = Host::new();
        let written = Arc::new(AtomicU64::new(0));
        let dropped = Arc::new(AtomicBool::new(false));
        let sink = Box::new(MockSink {
            path: "/dev/video10".into(),
            width: 320,
            height: 180,
            format: PixelFormat::Yuyv,
            written: Arc::clone(&written),
            dropped: Arc::clone(&dropped),
        });
        host.start_with_sink(sink, 30, false).expect("start mock sink");
        let mailbox = Arc::clone(
            &host
                .session
                .lock()
                .expect("session lock")
                .as_ref()
                .expect("active session")
                .mailbox,
        );
        let initial = sidecar::SidecarSettingsPayload {
            skin: Some(35),
            light: Some(40),
            auto_framing: Some(50),
            eye_contact: Some(true),
            background_mode: Some("preset".into()),
            background_preset: Some("warm_office".into()),
            ..Default::default()
        };
        let worker = sidecar::CameraWorkerProcess::spawn(
            None,
            None,
            None,
            320,
            180,
            30,
            true,
            &initial,
            move |pkt| {
                if let Ok(frame) = parse_frame_packet(pkt) {
                    let _ = mailbox.push(frame);
                }
            },
        )
        .expect("spawn synthetic onnx worker");
        *host.sidecar_proc.lock().expect("sidecar lock") = Some(worker);

        let deadline = Instant::now() + Duration::from_secs(5);
        while written.load(Ordering::Relaxed) < 3 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(25));
        }
        assert!(
            written.load(Ordering::Relaxed) >= 3,
            "expected >=3 YUYV frames delivered end-to-end from ONNX sidecar"
        );
        assert!(host.sidecar_preview_rgba().is_some());
        let st = host.status();
        assert_eq!(st.engine, "onnxSidecar");
        assert!(st.running);

        let stopped = host.stop();
        assert!(!stopped.running);
        assert!(!stopped.sidecar.running);
        assert!(dropped.load(Ordering::Acquire));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn streams_onnx_sidecar_frames_end_to_end_into_live_v4l2_device() {
        let _v4l2_guard = super::LIVE_V4L2_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let diag = diagnose();
        if !diag.virtual_device_ready || sidecar::resolve_python_binary().is_none() {
            return;
        }
        let host = Host::new();
        let status = host
            .start_with_platform_dir(
                StartConfig {
                    device_path: diag.recommended_device.clone(),
                    width: Some(640),
                    height: Some(360),
                    fps: Some(30),
                    test_pattern: Some(false),
                    preferred_format: Some(PixelFormat::Yuv420),
                    use_sidecar: Some(true),
                    input_device: None,
                    synthetic_sidecar: Some(true),
                    sidecar_settings: Some(sidecar::SidecarSettingsPayload {
                        skin: Some(40),
                        light: Some(45),
                        auto_framing: Some(55),
                        eye_contact: Some(true),
                        background_mode: Some("blur".into()),
                        background_blur_strength: Some(65),
                        ..Default::default()
                    }),
                },
                None,
            )
            .expect("start end-to-end onnx sidecar -> v4l2loopback");
        assert!(status.running);
        assert_eq!(status.engine, "onnxSidecar");

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut latest = host.status();
        while latest.frames_written < 3 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(50));
            latest = host.status();
        }
        assert!(
            latest.frames_written >= 3,
            "expected >=3 processed frames written to v4l2loopback, got {}",
            latest.frames_written
        );
        assert!(host.sidecar_preview_rgba().is_some());

        let stopped = host.stop();
        assert!(!stopped.running);
        assert!(!stopped.sidecar.running);
    }

    #[test]
    fn parses_binary_frame_packet_and_rejects_invalid_headers() {
        let width = 4u32;
        let height = 2u32;
        let payload = vec![128u8; (width * height * 4) as usize];
        let mut packet = Vec::with_capacity(FRAME_PACKET_HEADER_LEN + payload.len());
        packet.extend_from_slice(&FRAME_PACKET_MAGIC.to_le_bytes());
        packet.extend_from_slice(&width.to_le_bytes());
        packet.extend_from_slice(&height.to_le_bytes());
        packet.push(InputFrameFormat::Rgba as u8);
        packet.extend_from_slice(&[0, 0, 0]);
        packet.extend_from_slice(&payload);

        let parsed = parse_frame_packet(&packet).expect("valid packet");
        assert_eq!(parsed.width, width);
        assert_eq!(parsed.height, height);
        assert_eq!(parsed.format, InputFrameFormat::Rgba);
        assert_eq!(parsed.data.len(), payload.len());

        packet[0] ^= 0xFF;
        assert!(parse_frame_packet(&packet).is_err());

        // Reject 0x0 and odd-dimension RGBA packets.
        let mut zero_pkt = Vec::with_capacity(FRAME_PACKET_HEADER_LEN);
        zero_pkt.extend_from_slice(&FRAME_PACKET_MAGIC.to_le_bytes());
        zero_pkt.extend_from_slice(&0u32.to_le_bytes());
        zero_pkt.extend_from_slice(&0u32.to_le_bytes());
        zero_pkt.push(InputFrameFormat::Rgba as u8);
        zero_pkt.extend_from_slice(&[0, 0, 0]);
        assert!(parse_frame_packet(&zero_pkt).is_err());
    }

    #[test]
    fn handles_ten_start_stop_cycles_cleanly_without_leaks() {
        let host = Host::new();
        for cycle in 0..10u32 {
            let written = Arc::new(AtomicU64::new(0));
            let dropped = Arc::new(AtomicBool::new(false));
            let sink = Box::new(MockSink {
                path: format!("/dev/video{}", 10 + cycle),
                width: 64,
                height: 36,
                format: PixelFormat::Yuv420,
                written: Arc::clone(&written),
                dropped: Arc::clone(&dropped),
            });
            host.start_with_sink(sink, 30, true).expect("start cycle");
            let deadline = Instant::now() + Duration::from_secs(1);
            while written.load(Ordering::Relaxed) == 0 && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(5));
            }
            assert!(written.load(Ordering::Relaxed) >= 1);
            let stopped = host.stop();
            assert!(!stopped.running);
            assert!(
                dropped.load(Ordering::Acquire),
                "sink must be dropped before stop() returns"
            );
        }
    }

    #[test]
    fn pushes_raw_packet_to_sink_and_blocks_start_after_close() {
        let host = Host::new();
        let written = Arc::new(AtomicU64::new(0));
        let dropped = Arc::new(AtomicBool::new(false));
        let sink = Box::new(MockSink {
            path: "/dev/video10".into(),
            width: 4,
            height: 2,
            format: PixelFormat::Yuv420,
            written: Arc::clone(&written),
            dropped: Arc::clone(&dropped),
        });
        host.start_with_sink(sink, 30, false).expect("start");

        let mut packet = Vec::with_capacity(FRAME_PACKET_HEADER_LEN + 4 * 2 * 4);
        packet.extend_from_slice(&FRAME_PACKET_MAGIC.to_le_bytes());
        packet.extend_from_slice(&4u32.to_le_bytes());
        packet.extend_from_slice(&2u32.to_le_bytes());
        packet.push(InputFrameFormat::Rgba as u8);
        packet.extend_from_slice(&[0, 0, 0]);
        packet.extend_from_slice(&vec![200u8; 4 * 2 * 4]);

        host.push_raw_packet(&packet).expect("push packet");
        let deadline = Instant::now() + Duration::from_secs(1);
        while written.load(Ordering::Relaxed) == 0 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(written.load(Ordering::Relaxed) >= 1);

        host.close();
        assert!(dropped.load(Ordering::Acquire));

        let sink2 = Box::new(MockSink {
            path: "/dev/video10".into(),
            width: 4,
            height: 2,
            format: PixelFormat::Yuv420,
            written: Arc::new(AtomicU64::new(0)),
            dropped: Arc::new(AtomicBool::new(false)),
        });
        assert!(host.start_with_sink(sink2, 30, false).is_err());
    }

    #[test]
    fn validates_video_device_path_strictly() {
        assert_eq!(
            validate_video_device_path("/dev/video10").unwrap(),
            "/dev/video10"
        );
        assert!(validate_video_device_path("/dev/sda").is_err());
        assert!(validate_video_device_path("/dev/video10/../etc").is_err());
        assert!(validate_video_device_path("").is_err());
    }

    #[test]
    fn serializes_camera_backend_in_camel_case() {
        assert_eq!(
            serde_json::to_string(&CameraBackend::V4l2Loopback).unwrap(),
            "\"v4l2Loopback\""
        );
        assert_eq!(
            serde_json::to_string(&CameraBackend::PipeWire).unwrap(),
            "\"pipeWire\""
        );
        assert_eq!(
            serde_json::to_string(&CameraBackend::ObsVirtualCam).unwrap(),
            "\"obsVirtualCam\""
        );
        assert_eq!(
            serde_json::to_string(&CameraBackend::WindowsMediaFoundation).unwrap(),
            "\"windowsMediaFoundation\""
        );
        assert_eq!(
            serde_json::to_string(&CameraBackend::WindowsDirectShow).unwrap(),
            "\"windowsDirectShow\""
        );
        assert_eq!(
            serde_json::to_string(&CameraBackend::MacOsCmio).unwrap(),
            "\"macOsCmio\""
        );
        assert_eq!(
            serde_json::to_string(&CameraBackend::Unsupported).unwrap(),
            "\"unsupported\""
        );
    }
}
