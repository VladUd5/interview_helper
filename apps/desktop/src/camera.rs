use std::{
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
pub const DEFAULT_CARD_LABEL: &str = "Replika Camera";
pub const DEFAULT_VIDEO_NR: u32 = 10;
pub const FRAME_PACKET_MAGIC: u32 = 0x5250_4B46; // "RPKF"
pub const FRAME_PACKET_HEADER_LEN: usize = 16;

pub const MODPROBE_COMMAND: &str =
    "sudo modprobe v4l2loopback devices=1 video_nr=10 card_label=\"Replika Camera\" exclusive_caps=1";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PixelFormat {
    Yuv420,
    Nv12,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InputFrameFormat {
    Rgba = 0,
    Yuv420 = 1,
    Nv12 = 2,
}

impl InputFrameFormat {
    pub fn from_u8(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Rgba),
            1 => Some(Self::Yuv420),
            2 => Some(Self::Nv12),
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
    pub diagnostics: CameraDiagnostics,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartConfig {
    pub device_path: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<u32>,
    pub test_pattern: Option<bool>,
}

/// Abstract virtual camera output sink so platform drivers (Linux v4l2loopback,
/// future Windows DirectShow/MediaFoundation or macOS CoreMediaIO) stay isolated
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
                let yuv_len = yuv_buffer_size(width, height);
                let mut yuv_buf = vec![0u8; yuv_len];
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
                            (InputFrameFormat::Yuv420, PixelFormat::Yuv420)
                            | (InputFrameFormat::Nv12, PixelFormat::Nv12) => {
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
                // `sink` is dropped here, immediately closing `/dev/videoN`.
            })
            .map_err(|_| Failure::new("camera-thread-failed", "Не удалось запустить поток виртуальной камеры."))?;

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

#[derive(Clone)]
pub struct Host {
    lifecycle: Arc<Mutex<()>>,
    closed: Arc<AtomicBool>,
    session: Arc<Mutex<Option<ActiveSession>>>,
}

impl Host {
    pub fn new() -> Self {
        Self {
            lifecycle: Arc::new(Mutex::new(())),
            closed: Arc::new(AtomicBool::new(false)),
            session: Arc::new(Mutex::new(None)),
        }
    }

    pub fn status(&self) -> CameraStatus {
        let diagnostics = diagnose();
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
                last_error: active.stats.error(),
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
                diagnostics,
            },
        }
    }

    pub fn start(&self, config: StartConfig) -> Result<CameraStatus, Failure> {
        let _life = self.lifecycle.lock().expect("camera lifecycle lock");
        if self.closed.load(Ordering::Acquire) {
            return Err(Failure::new(
                "vcam-closing",
                "Приложение завершает работу.",
            ));
        }

        let width = validate_dimension(config.width.unwrap_or(DEFAULT_WIDTH), 320, 1920)?;
        let height = validate_dimension(config.height.unwrap_or(DEFAULT_HEIGHT), 180, 1080)?;
        let fps = config.fps.unwrap_or(DEFAULT_FPS).clamp(10, 60);
        let test_pattern = config.test_pattern.unwrap_or(false);

        let diagnostics = diagnose();
        let target_path = match config.device_path.filter(|s| !s.trim().is_empty()) {
            Some(path) => validate_video_device_path(&path)?,
            None => diagnostics.recommended_device.clone().ok_or_else(|| {
                let message = diagnostics.error.clone().unwrap_or_else(|| {
                    "Виртуальная камера v4l2loopback не найдена. Выполните настройку модуля ядра."
                        .into()
                });
                Failure::new("vcam-unavailable", message)
            })?,
        };

        // Stop any existing session first (outside the short `session` lock) so
        // the device descriptor is released before reopening.
        let existing = self.session.lock().expect("camera session lock").take();
        if let Some(mut session) = existing {
            session.stop();
        }

        let sink = open_platform_sink(&target_path, width, height, fps)?;
        let active = ActiveSession::spawn(sink, fps, test_pattern)?;
        *self.session.lock().expect("camera session lock") = Some(active);
        Ok(self.status())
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
        let existing = self.session.lock().expect("camera session lock").take();
        if let Some(mut session) = existing {
            session.stop();
        }
        self.status()
    }

    pub fn close(&self) {
        let _life = self.lifecycle.lock().expect("camera lifecycle lock");
        self.closed.store(true, Ordering::Release);
        let existing = self.session.lock().expect("camera session lock").take();
        if let Some(mut session) = existing {
            session.stop();
        }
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
        InputFrameFormat::Rgba => (width as usize)
            .checked_mul(height as usize)
            .and_then(|px| px.checked_mul(4)),
        InputFrameFormat::Yuv420 | InputFrameFormat::Nv12 => Some(yuv_buffer_size(width, height)),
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

pub fn yuv_buffer_size(width: u32, height: u32) -> usize {
    let y_size = (width as usize) * (height as usize);
    y_size + (y_size / 2)
}

/// Fast BT.601 studio-range RGBA -> YUV420 planar (I420 / YU12) conversion.
pub fn rgba_to_yuv420(rgba: &[u8], width: u32, height: u32, out: &mut [u8]) -> bool {
    let w = width as usize;
    let h = height as usize;
    if w % 2 != 0 || h % 2 != 0 || rgba.len() != w * h * 4 || out.len() != yuv_buffer_size(width, height) {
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
    if w % 2 != 0 || h % 2 != 0 || rgba.len() != w * h * 4 || out.len() != yuv_buffer_size(width, height) {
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

#[cfg(target_os = "linux")]
mod linux_v4l2 {
    use super::*;
    use std::{
        ffi::CString,
        fs::{self, File, OpenOptions},
        io::Write,
        mem,
        os::unix::{fs::OpenOptionsExt, io::AsRawFd},
        path::Path,
    };

    const V4L2_BUF_TYPE_VIDEO_OUTPUT: u32 = 2;
    const V4L2_FIELD_NONE: u32 = 1;
    const V4L2_CAP_VIDEO_CAPTURE: u32 = 0x0000_0001;
    const V4L2_CAP_VIDEO_OUTPUT: u32 = 0x0000_0002;
    const V4L2_CAP_DEVICE_CAPS: u32 = 0x8000_0000;

    const V4L2_PIX_FMT_YUV420: u32 = 0x3231_5559; // 'YU12'
    const V4L2_PIX_FMT_NV12: u32 = 0x3231_564E; // 'NV12'

    // Verified against <linux/videodev2.h> on Linux x86_64:
    // sizeof(v4l2_capability) = 104, sizeof(v4l2_format) = 208, sizeof(v4l2_streamparm) = 204.
    const VIDIOC_QUERYCAP: libc::c_ulong = 0x8068_5600;
    const VIDIOC_S_FMT: libc::c_ulong = 0xC0D0_5605;
    const VIDIOC_S_PARM: libc::c_ulong = 0xC0CC_5616;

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

    fn query_device(path: &str) -> Option<CameraDevice> {
        let accessible = is_rw_accessible(path);
        // Open read-only + non-blocking for VIDIOC_QUERYCAP so probing never
        // contends with active capture streams or exclusive_caps v4l2loopback sinks.
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(path)
            .ok();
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
                let is_virtual = driver.eq_ignore_ascii_case("v4l2 loopback")
                    || name.to_ascii_lowercase().contains("replika camera")
                    || driver.to_ascii_lowercase().contains("loopback");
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
        let is_virtual = name.to_ascii_lowercase().contains("replika camera")
            || name.to_ascii_lowercase().contains("v4l2loopback")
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

    pub fn diagnose() -> CameraDiagnostics {
        let module_loaded = Path::new("/sys/module/v4l2loopback").exists();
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
                if let Some(dev) = query_device(&path) {
                    if dev.is_virtual {
                        virtual_devices.push(dev);
                    } else if dev.can_capture {
                        physical_devices.push(dev);
                    }
                }
            }
        }

        let preferred_virtual = virtual_devices
            .iter()
            .find(|d| d.name.eq_ignore_ascii_case(DEFAULT_CARD_LABEL) && d.accessible)
            .or_else(|| virtual_devices.iter().find(|d| d.accessible && d.can_output))
            .or_else(|| virtual_devices.first());

        let virtual_device_ready = preferred_virtual
            .is_some_and(|d| d.accessible && d.can_output);

        let error = if !module_loaded && virtual_devices.is_empty() {
            Some("Модуль ядра v4l2loopback не загружен. Запустите команду настройки ниже.".into())
        } else if virtual_devices.is_empty() {
            Some("Модуль v4l2loopback загружен, но виртуальное устройство /dev/video* не найдено.".into())
        } else if !virtual_device_ready {
            Some("Нет прав на запись в виртуальную камеру (/dev/video*). Добавьте пользователя в группу video.".into())
        } else {
            None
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
        }
    }

    pub struct V4l2Sink {
        file: File,
        path: String,
        width: u32,
        height: u32,
        format: PixelFormat,
    }

    impl V4l2Sink {
        pub fn open(path: &str, width: u32, height: u32, fps: u32) -> Result<Self, Failure> {
            let file = OpenOptions::new().read(true).write(true).open(path).map_err(|err| {
                match err.kind() {
                    std::io::ErrorKind::NotFound => Failure::new(
                        "vcam-not-found",
                        format!("Устройство {path} не найдено. Проверьте, что загружен модуль v4l2loopback."),
                    ),
                    std::io::ErrorKind::PermissionDenied => Failure::new(
                        "vcam-permission-denied",
                        format!("Нет прав на доступ к {path}. Добавьте пользователя в группу video и перезайдите в систему."),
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

            let format = match try_set_format(&file, width, height, PixelFormat::Yuv420) {
                Ok(()) => PixelFormat::Yuv420,
                Err(_) => {
                    try_set_format(&file, width, height, PixelFormat::Nv12).map_err(|_| {
                        Failure::new(
                            "vcam-format-failed",
                            format!("Устройство {path} не приняло формат YUV420/NV12 {width}×{height}."),
                        )
                    })?;
                    PixelFormat::Nv12
                }
            };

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
        let expected_fourcc = match format {
            PixelFormat::Yuv420 => V4L2_PIX_FMT_YUV420,
            PixelFormat::Nv12 => V4L2_PIX_FMT_NV12,
        };
        let expected_size = yuv_buffer_size(width, height) as u32;
        let mut fmt: V4l2Format = unsafe { mem::zeroed() };
        fmt.type_ = V4L2_BUF_TYPE_VIDEO_OUTPUT;
        fmt.fmt.pix = V4l2PixFormat {
            width,
            height,
            pixelformat: expected_fourcc,
            field: V4L2_FIELD_NONE,
            bytesperline: width,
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
        // Verify driver-negotiated format matches requested dimensions, fourcc, stride, and size.
        let negotiated = unsafe { fmt.fmt.pix };
        if negotiated.pixelformat != expected_fourcc
            || negotiated.width != width
            || negotiated.height != height
            || (negotiated.bytesperline != 0 && negotiated.bytesperline != width)
            || negotiated.sizeimage != expected_size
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
}

pub fn diagnose() -> CameraDiagnostics {
    #[cfg(target_os = "linux")]
    {
        linux_v4l2::diagnose()
    }
    #[cfg(not(target_os = "linux"))]
    {
        CameraDiagnostics {
            supported_os: false,
            module_loaded: false,
            virtual_device_ready: false,
            recommended_device: None,
            setup_command: MODPROBE_COMMAND.into(),
            error: Some("Виртуальная камера v4l2loopback поддерживается только на Linux.".into()),
            virtual_devices: Vec::new(),
            physical_devices: Vec::new(),
        }
    }
}

fn open_platform_sink(
    path: &str,
    width: u32,
    height: u32,
    fps: u32,
) -> Result<Box<dyn FrameSink>, Failure> {
    #[cfg(target_os = "linux")]
    {
        let sink = linux_v4l2::V4l2Sink::open(path, width, height, fps)?;
        Ok(Box::new(sink))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (path, width, height, fps);
        Err(Failure::new(
            "vcam-unsupported-os",
            "Виртуальная камера v4l2loopback поддерживается только на Linux.",
        ))
    }
}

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
            assert_eq!(bytes.len(), yuv_buffer_size(self.width, self.height));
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
            assert!(dropped.load(Ordering::Acquire), "sink must be dropped before stop() returns");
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
        assert_eq!(validate_video_device_path("/dev/video10").unwrap(), "/dev/video10");
        assert!(validate_video_device_path("/dev/sda").is_err());
        assert!(validate_video_device_path("/dev/video10/../etc").is_err());
        assert!(validate_video_device_path("").is_err());
    }
}
