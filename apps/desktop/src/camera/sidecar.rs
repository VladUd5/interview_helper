//! Lifecycle manager for the native Stage 1 ONNX Runtime camera worker (`apps/desktop/camera-worker`).
//!
//! Spawns Python `camera-worker/main.py` in an isolated process group, streams dynamic
//! JSON-lines settings over `stdin`, reads binary `RPKF` frames from `stdout` directly
//! into the virtual camera `FrameMailbox` (plus a lightweight 320×180 preview buffer),
//! parses `RPKT:` telemetry from `stderr`, and guarantees child termination on `stop`/`Drop`.

use std::{
    fs,
    io::{BufRead, BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{
    checked_rgba_buffer_size, checked_yuv_buffer_size, checked_yuyv_buffer_size, InputFrameFormat,
    FRAME_PACKET_HEADER_LEN, FRAME_PACKET_MAGIC,
};
use crate::sidecar::Failure;

pub const PREVIEW_WIDTH: u32 = 320;
pub const PREVIEW_HEIGHT: u32 = 180;
const TELEMETRY_PREFIX: &str = "RPKT:";
const MAX_TELEMETRY_LINE: u64 = 64 * 1024;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsLoadedState {
    pub rvm: bool,
    pub face_mesh: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarTelemetry {
    pub available: bool,
    pub running: bool,
    pub execution_provider: String,
    pub models_loaded: ModelsLoadedState,
    pub fps: f32,
    pub latency_ms: f32,
    pub frames_sent: u64,
    pub eye_guard: String,
    pub background_mode: String,
    pub last_error: Option<String>,
}

impl SidecarTelemetry {
    pub fn idle_for_resource_dir(resource_dir: Option<&Path>) -> Self {
        Self {
            available: resolve_camera_worker_script(resource_dir).is_some()
                && resolve_python_binary().is_some(),
            running: false,
            execution_provider: "cpu".into(),
            models_loaded: ModelsLoadedState::default(),
            fps: 0.0,
            latency_ms: 0.0,
            frames_sent: 0,
            eye_guard: "disabled".into(),
            background_mode: "none".into(),
            last_error: None,
        }
    }
}

impl Default for SidecarTelemetry {
    fn default() -> Self {
        Self::idle_for_resource_dir(None)
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarSettingsPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skin: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub light: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_framing: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eye_contact: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background_blur_strength: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background_preset: Option<String>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub background_image_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preferred_provider: Option<String>,
}

pub fn resolve_python_binary() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("REPLIKA_PYTHON_BIN") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    let candidates: &[&str] = if cfg!(windows) {
        &["python.exe", "python3.exe"]
    } else {
        &["python3", "python"]
    };
    for bin in candidates {
        if Command::new(bin)
            .arg("--version")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
        {
            return Some(PathBuf::from(bin));
        }
    }
    None
}

pub fn resolve_camera_worker_script(resource_dir: Option<&Path>) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(dir) = resource_dir {
        candidates.push(dir.join("camera-worker").join("main.py"));
    }
    candidates.push(PathBuf::from("/usr/lib/Replika/platform/camera-worker/main.py"));
    #[cfg(debug_assertions)]
    candidates.push(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("camera-worker")
            .join("main.py"),
    );

    for candidate in candidates {
        if candidate.is_file() {
            if let Ok(canon) = fs::canonicalize(&candidate) {
                if canon.is_file() {
                    return Some(canon);
                }
            }
        }
    }
    None
}

/// Downscales an RGBA frame to `320×180` using fast nearest-neighbor box sampling
/// for the settings preview canvas without extra dependencies.
pub fn downscale_rgba_preview(src: &[u8], src_w: u32, src_h: u32, dst: &mut [u8]) -> bool {
    let pw = PREVIEW_WIDTH as usize;
    let ph = PREVIEW_HEIGHT as usize;
    let sw = src_w as usize;
    let sh = src_h as usize;
    if sw == 0 || sh == 0 || src.len() != sw * sh * 4 || dst.len() != pw * ph * 4 {
        return false;
    }
    for py in 0..ph {
        let sy = (py * sh) / ph;
        let src_row = sy * sw * 4;
        let dst_row = py * pw * 4;
        for px in 0..pw {
            let sx = (px * sw) / pw;
            let s_idx = src_row + sx * 4;
            let d_idx = dst_row + px * 4;
            dst[d_idx..d_idx + 4].copy_from_slice(&src[s_idx..s_idx + 4]);
        }
    }
    true
}

pub struct CameraWorkerProcess {
    child: Mutex<Child>,
    stdin: Mutex<BufWriter<ChildStdin>>,
    stopping: Arc<AtomicBool>,
    telemetry: Arc<Mutex<SidecarTelemetry>>,
    preview_rgba: Arc<Mutex<Option<Vec<u8>>>>,
    stdout_thread: Option<JoinHandle<()>>,
    stderr_thread: Option<JoinHandle<()>>,
}

fn terminate_child_process(child: &mut Child) {
    if child.try_wait().ok().flatten().is_none() {
        #[cfg(unix)]
        unsafe {
            libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL);
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl CameraWorkerProcess {
    pub fn spawn<F>(
        resource_dir: Option<&Path>,
        allowed_bg_dir: Option<&Path>,
        input_device: Option<&str>,
        width: u32,
        height: u32,
        fps: u32,
        synthetic: bool,
        initial_settings: &SidecarSettingsPayload,
        on_packet: F,
    ) -> Result<Self, Failure>
    where
        F: Fn(&[u8]) + Send + 'static,
    {
        let python_bin = resolve_python_binary().ok_or_else(|| {
            Failure::new(
                "camera-worker-python-missing",
                "Интерпретатор Python 3 для ONNX-модуля камеры не найден.",
            )
        })?;
        let script_path = resolve_camera_worker_script(resource_dir).ok_or_else(|| {
            Failure::new(
                "camera-worker-script-missing",
                "Модуль camera-worker не найден в каталоге приложения.",
            )
        })?;

        let mut cmd = Command::new(python_bin);
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut cmd, 0);

        if let Some(bg_dir) = allowed_bg_dir {
            cmd.env("REPLIKA_CAMERA_BG_DIR", bg_dir);
        }

        cmd.arg(&script_path)
            .arg("--width")
            .arg(width.to_string())
            .arg("--height")
            .arg(height.to_string())
            .arg("--fps")
            .arg(fps.to_string());

        if let Some(prov) = initial_settings
            .preferred_provider
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            let norm = if prov.trim().eq_ignore_ascii_case("dml") {
                "directml"
            } else {
                prov.trim()
            };
            cmd.arg("--provider").arg(norm);
        }

        if synthetic {
            cmd.arg("--synthetic");
        } else if let Some(dev) = input_device.filter(|s| !s.trim().is_empty()) {
            cmd.arg("--device").arg(dev.trim());
        }

        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| {
                Failure::new(
                    "camera-worker-spawn-failed",
                    "Не удалось запустить локальный ONNX-воркер камеры.",
                )
            })?;

        let child_stdin = child.stdin.take().expect("piped camera-worker stdin");
        let mut child_stdout = child.stdout.take().expect("piped camera-worker stdout");
        let child_stderr = child.stderr.take().expect("piped camera-worker stderr");

        let stopping = Arc::new(AtomicBool::new(false));
        let telemetry = Arc::new(Mutex::new(SidecarTelemetry {
            available: true,
            running: true,
            ..SidecarTelemetry::default()
        }));
        let preview_rgba = Arc::new(Mutex::new(None));

        let stop_stdout = Arc::clone(&stopping);
        let preview_stdout = Arc::clone(&preview_rgba);
        let telem_stdout = Arc::clone(&telemetry);
        let stdout_thread = match thread::Builder::new()
            .name("replika-cam-onnx-frames".into())
            .spawn(move || {
                let mut header = [0u8; FRAME_PACKET_HEADER_LEN];
                let mut packet_buf = Vec::new();
                let mut preview_counter: u64 = 0;

                while !stop_stdout.load(Ordering::Acquire) {
                    if child_stdout.read_exact(&mut header).is_err() {
                        break;
                    }
                    let magic = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
                    if magic != FRAME_PACKET_MAGIC {
                        break;
                    }
                    let pkt_w = u32::from_le_bytes([header[4], header[5], header[6], header[7]]);
                    let pkt_h = u32::from_le_bytes([header[8], header[9], header[10], header[11]]);
                    let Some(fmt) = InputFrameFormat::from_u8(header[12]) else {
                        break;
                    };
                    let Some(payload_len) = (match fmt {
                        InputFrameFormat::Rgba => checked_rgba_buffer_size(pkt_w, pkt_h),
                        InputFrameFormat::Yuv420 | InputFrameFormat::Nv12 => {
                            checked_yuv_buffer_size(pkt_w, pkt_h)
                        }
                        InputFrameFormat::Yuyv => checked_yuyv_buffer_size(pkt_w, pkt_h),
                    }) else {
                        break;
                    };
                    if payload_len == 0 || payload_len > 32 * 1024 * 1024 {
                        break;
                    }

                    let total_len = FRAME_PACKET_HEADER_LEN + payload_len;
                    if packet_buf.len() != total_len {
                        packet_buf.resize(total_len, 0);
                    }
                    packet_buf[..FRAME_PACKET_HEADER_LEN].copy_from_slice(&header);
                    if child_stdout
                        .read_exact(&mut packet_buf[FRAME_PACKET_HEADER_LEN..])
                        .is_err()
                    {
                        break;
                    }

                    on_packet(&packet_buf);

                    // Refresh lightweight 320x180 preview every 3rd frame (~10 fps)
                    if matches!(fmt, InputFrameFormat::Rgba) && preview_counter % 3 == 0 {
                        let mut preview = vec![0u8; (PREVIEW_WIDTH * PREVIEW_HEIGHT * 4) as usize];
                        if downscale_rgba_preview(
                            &packet_buf[FRAME_PACKET_HEADER_LEN..],
                            pkt_w,
                            pkt_h,
                            &mut preview,
                        ) {
                            *preview_stdout.lock().expect("preview lock") = Some(preview);
                        }
                    }
                    preview_counter = preview_counter.wrapping_add(1);
                }

                let mut guard = telem_stdout.lock().expect("telemetry lock");
                guard.running = false;
            }) {
            Ok(handle) => handle,
            Err(_) => {
                drop(child_stdin);
                terminate_child_process(&mut child);
                return Err(Failure::new(
                    "camera-worker-thread-failed",
                    "Не удалось запустить поток чтения кадров ONNX-воркера.",
                ));
            }
        };

        let stop_stderr = Arc::clone(&stopping);
        let telem_stderr = Arc::clone(&telemetry);
        let stderr_thread = match thread::Builder::new()
            .name("replika-cam-onnx-telemetry".into())
            .spawn(move || {
                let mut reader = BufReader::new(child_stderr);
                let mut raw = Vec::new();
                while !stop_stderr.load(Ordering::Acquire) {
                    raw.clear();
                    let read = (&mut reader)
                        .take(MAX_TELEMETRY_LINE)
                        .read_until(b'\n', &mut raw);
                    if !matches!(read, Ok(n) if n > 0) {
                        break;
                    }
                    let line = String::from_utf8_lossy(&raw);
                    let Some(json_part) = line.trim().strip_prefix(TELEMETRY_PREFIX) else {
                        continue;
                    };
                    let Ok(val) = serde_json::from_str::<Value>(json_part) else {
                        continue;
                    };
                    apply_telemetry_event(&telem_stderr, &val);
                }
            }) {
            Ok(handle) => handle,
            Err(_) => {
                stopping.store(true, Ordering::Release);
                drop(child_stdin);
                terminate_child_process(&mut child);
                let _ = stdout_thread.join();
                return Err(Failure::new(
                    "camera-worker-thread-failed",
                    "Не удалось запустить поток телеметрии ONNX-воркера.",
                ));
            }
        };

        let proc_handle = Self {
            child: Mutex::new(child),
            stdin: Mutex::new(BufWriter::new(child_stdin)),
            stopping,
            telemetry,
            preview_rgba,
            stdout_thread: Some(stdout_thread),
            stderr_thread: Some(stderr_thread),
        };
        let _ = proc_handle.configure(initial_settings);
        Ok(proc_handle)
    }

    pub fn configure(&self, settings: &SidecarSettingsPayload) -> Result<(), Failure> {
        if self.stopping.load(Ordering::Acquire) {
            return Err(Failure::new(
                "camera-worker-stopping",
                "ONNX-воркер камеры останавливается.",
            ));
        }
        let msg = json!({
            "op": "configure",
            "settings": settings,
        });
        let mut writer = self.stdin.lock().expect("camera-worker stdin lock");
        serde_json::to_writer(&mut *writer, &msg)
            .and_then(|_| writer.write_all(b"\n").map_err(serde_json::Error::io))
            .and_then(|_| writer.flush().map_err(serde_json::Error::io))
            .map_err(|_| {
                Failure::new(
                    "camera-worker-ipc-failed",
                    "Не удалось передать настройки в ONNX-воркер камеры.",
                )
            })
    }

    pub fn telemetry(&self) -> SidecarTelemetry {
        self.telemetry.lock().expect("telemetry lock").clone()
    }

    pub fn latest_preview_rgba(&self) -> Option<Vec<u8>> {
        self.preview_rgba.lock().expect("preview lock").clone()
    }

    pub fn stop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        {
            let mut child = self.child.lock().expect("camera-worker child lock");
            if child.try_wait().ok().flatten().is_none() {
                if let Ok(mut writer) = self.stdin.try_lock() {
                    let _ = writer
                        .write_all(b"{\"op\":\"shutdown\"}\n")
                        .and_then(|_| writer.flush());
                }
                for _ in 0..10 {
                    if child.try_wait().ok().flatten().is_some() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(25));
                }
                if child.try_wait().ok().flatten().is_none() {
                    #[cfg(unix)]
                    unsafe {
                        libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL);
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
        if let Some(handle) = self.stdout_thread.take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.stderr_thread.take() {
            let _ = handle.join();
        }
        *self.preview_rgba.lock().expect("preview lock") = None;
        self.telemetry.lock().expect("telemetry lock").running = false;
    }
}

impl Drop for CameraWorkerProcess {
    fn drop(&mut self) {
        self.stop();
    }
}

fn apply_telemetry_event(store: &Arc<Mutex<SidecarTelemetry>>, val: &Value) {
    let mut guard = store.lock().expect("telemetry lock");
    let event_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    if let Some(prov) = val.get("executionProvider").and_then(Value::as_str) {
        guard.execution_provider = prov.to_owned();
    }
    if let Some(models) = val.get("modelsLoaded") {
        guard.models_loaded.rvm = models.get("rvm").and_then(Value::as_bool).unwrap_or(false);
        guard.models_loaded.face_mesh = models
            .get("faceMesh")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    }
    match event_type {
        "ready" => {
            guard.running = true;
            guard.last_error = None;
        }
        "telemetry" => {
            guard.running = true;
            if let Some(fps) = val.get("fps").and_then(Value::as_f64) {
                guard.fps = fps as f32;
            }
            if let Some(lat) = val.get("latencyMs").and_then(Value::as_f64) {
                guard.latency_ms = lat as f32;
            }
            if let Some(sent) = val.get("framesSent").and_then(Value::as_u64) {
                guard.frames_sent = sent;
            }
            if let Some(eye) = val.get("eyeGuard").and_then(Value::as_str) {
                guard.eye_guard = eye.to_owned();
            }
            if let Some(bg) = val.get("backgroundMode").and_then(Value::as_str) {
                guard.background_mode = bg.to_owned();
            }
        }
        "error" => {
            guard.running = false;
            guard.last_error = Some(
                val.get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("Ошибка локального ONNX-воркера камеры.")
                    .to_owned(),
            );
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    #[test]
    fn downscales_rgba_to_320x180_preview_cleanly() {
        let src = vec![200u8; 640 * 360 * 4];
        let mut dst = vec![0u8; (PREVIEW_WIDTH * PREVIEW_HEIGHT * 4) as usize];
        assert!(downscale_rgba_preview(&src, 640, 360, &mut dst));
        assert!(dst.iter().all(|&b| b == 200));
    }

    #[test]
    fn spawns_synthetic_camera_worker_receives_rpkf_frames_and_stops_cleanly() {
        if resolve_python_binary().is_none() || resolve_camera_worker_script(None).is_none() {
            return;
        }
        let received = Arc::new(AtomicU64::new(0));
        let received_clone = Arc::clone(&received);
        let initial = SidecarSettingsPayload {
            skin: Some(35),
            light: Some(40),
            auto_framing: Some(50),
            eye_contact: Some(true),
            background_mode: Some("preset".into()),
            background_preset: Some("studio_slate".into()),
            ..Default::default()
        };

        let mut worker = CameraWorkerProcess::spawn(
            None,
            None,
            None,
            320,
            180,
            30,
            true,
            &initial,
            move |pkt| {
                if pkt.len() == FRAME_PACKET_HEADER_LEN + 320 * 180 * 4 {
                    received_clone.fetch_add(1, Ordering::Relaxed);
                }
            },
        )
        .expect("spawn synthetic camera-worker");

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while received.load(Ordering::Relaxed) < 2 && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(25));
        }
        assert!(
            received.load(Ordering::Relaxed) >= 2,
            "must receive RPKF frames from ONNX sidecar"
        );
        assert!(worker.latest_preview_rgba().is_some());

        worker
            .configure(&SidecarSettingsPayload {
                background_mode: Some("blur".into()),
                background_blur_strength: Some(60),
                ..initial
            })
            .expect("live configure");

        worker.stop();
        assert!(!worker.telemetry().running);
    }

    #[test]
    fn ignores_client_supplied_background_image_path_on_deserialization() {
        let parsed: SidecarSettingsPayload = serde_json::from_str(
            r#"{"skin":42,"backgroundMode":"image","backgroundImagePath":"/etc/passwd"}"#,
        )
        .expect("deserialize settings");
        assert_eq!(parsed.skin, Some(42));
        assert_eq!(parsed.background_image_path, None);

        // Partial payload must omit null fields when serialized to Python worker.
        let partial = SidecarSettingsPayload {
            background_mode: Some("image".into()),
            background_image_path: Some("/tmp/safe.png".into()),
            ..Default::default()
        };
        let serialized = serde_json::to_string(&partial).expect("serialize partial");
        assert!(!serialized.contains("\"skin\""));
        assert!(!serialized.contains("\"eyeContact\""));
        assert!(serialized.contains("\"backgroundImagePath\":\"/tmp/safe.png\""));
    }

    #[test]
    fn resolves_sidecar_availability_from_explicit_resource_dir() {
        if resolve_python_binary().is_none() {
            return;
        }
        let unique = std::env::temp_dir().join(format!(
            "replika-cam-res-test-{}",
            std::process::id()
        ));
        let worker_dir = unique.join("camera-worker");
        fs::create_dir_all(&worker_dir).expect("create resource dir");
        fs::write(worker_dir.join("main.py"), "# stub\n").expect("write main.py");

        let telem = SidecarTelemetry::idle_for_resource_dir(Some(unique.as_path()));
        assert!(telem.available);
        assert!(resolve_camera_worker_script(Some(unique.as_path())).is_some());

        let _ = fs::remove_dir_all(&unique);
    }
}
