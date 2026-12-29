//! Linux audio backend: PipeWire / PulseAudio (with PulseAudio < 15.99 text fallback)
//! and ALSA (`arecord`) fallback.
//!
//! Key guarantees:
//! - Fixes `monitor_of_sink` / `monitor_source` classification so system-audio monitors
//!   are reliably separated from microphones across PipeWire and PulseAudio versions.
//! - Resolves `"default"` dynamically to the active default source (microphone) or
//!   default sink monitor (system audio).
//! - Handles `Stream moved to device` (e.g. Bluetooth HFP/A2DP switches, headset hot-plug)
//!   without killing the capture stream.
//! - Handles `SUSPENDED` sinks/sources without false "Сигнал недоступен" errors.
//! - Monitors hot-plug events via `pactl subscribe`.

use crate::audio::{AudioBackendKind, AudioDevice, AudioDeviceList};
use serde_json::Value;

/// Parsed result of `pactl info`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PactlDefaults {
    pub default_source: Option<String>,
    pub default_sink: Option<String>,
    pub server_name: Option<String>,
}

/// Parses `pactl info` output (with `LC_ALL=C`).
pub fn parse_pactl_info(stdout: &str) -> PactlDefaults {
    let mut defaults = PactlDefaults::default();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(val) = trimmed.strip_prefix("Default Source:") {
            let v = val.trim();
            if !v.is_empty() && v != "n/a" {
                defaults.default_source = Some(v.to_owned());
            }
        } else if let Some(val) = trimmed.strip_prefix("Default Sink:") {
            let v = val.trim();
            if !v.is_empty() && v != "n/a" {
                defaults.default_sink = Some(v.to_owned());
            }
        } else if let Some(val) = trimmed.strip_prefix("Server Name:") {
            let v = val.trim();
            if !v.is_empty() {
                defaults.server_name = Some(v.to_owned());
            }
        }
    }
    defaults
}

fn is_valid_monitor_field(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Number(n)) => n.as_u64() != Some(4_294_967_295),
        Some(Value::String(s)) => {
            let t = s.trim();
            !t.is_empty() && !t.eq_ignore_ascii_case("n/a") && t != "4294967295" && t != "(null)"
        }
        Some(Value::Bool(b)) => *b,
        _ => false,
    }
}

fn is_monitor_source_json(name: &str, item: &Value) -> bool {
    if name.ends_with(".monitor") {
        return true;
    }
    // PulseAudio JSON uses `monitor_source` (in some versions) or `monitor_of_sink` (in others).
    if is_valid_monitor_field(item.get("monitor_of_sink"))
        || is_valid_monitor_field(item.get("monitor_source"))
    {
        return true;
    }
    if let Some(props) = item.get("properties").and_then(Value::as_object) {
        if props
            .get("device.class")
            .and_then(Value::as_str)
            .is_some_and(|v| v.eq_ignore_ascii_case("monitor"))
        {
            return true;
        }
    }
    false
}

fn extract_label_json(name: &str, item: &Value) -> String {
    let props = item.get("properties").and_then(Value::as_object);
    let candidates = [
        item.get("description").and_then(Value::as_str),
        props.and_then(|p| p.get("device.description")).and_then(Value::as_str),
        props.and_then(|p| p.get("node.description")).and_then(Value::as_str),
        props.and_then(|p| p.get("alsa.name")).and_then(Value::as_str),
        props.and_then(|p| p.get("alsa.card_name")).and_then(Value::as_str),
        props.and_then(|p| p.get("device.product.name")).and_then(Value::as_str),
    ];
    for candidate in candidates.into_iter().flatten() {
        let trimmed = candidate.trim();
        if !trimmed.is_empty()
            && !trimmed.eq_ignore_ascii_case("null")
            && !trimmed.eq_ignore_ascii_case("(null)")
        {
            return trimmed.chars().take(256).collect();
        }
    }
    name.to_owned()
}

/// Parses `pactl --format=json list sources` output.
pub fn parse_pactl_json_sources(
    stdout: &str,
    defaults: &PactlDefaults,
    backend: AudioBackendKind,
) -> Result<AudioDeviceList, String> {
    let raw: Value = serde_json::from_str(stdout)
        .map_err(|_| "Не удалось разобрать JSON-список источников pactl.".to_owned())?;
    let Some(items) = raw.as_array() else {
        return Err("Список источников pactl имеет неверный формат.".to_owned());
    };

    let default_monitor = defaults
        .default_sink
        .as_ref()
        .map(|sink| format!("{sink}.monitor"));

    let mut microphone = Vec::new();
    let mut system = Vec::new();

    for item in items.iter().take(256) {
        let Some(name) = item.get("name").and_then(Value::as_str) else {
            continue;
        };
        if name.is_empty() || name.len() > 512 || name.starts_with('@') || name.contains('\0') {
            continue;
        }
        let is_monitor = is_monitor_source_json(name, item);
        let label = extract_label_json(name, item);
        let is_default = if is_monitor {
            default_monitor.as_deref() == Some(name)
        } else {
            defaults.default_source.as_deref() == Some(name)
        };
        let device = AudioDevice {
            id: name.to_owned(),
            label,
            is_default,
            is_virtual: false,
            available: true,
        };
        if is_monitor {
            system.push(device);
        } else {
            microphone.push(device);
        }
    }

    Ok(AudioDeviceList {
        microphone,
        system,
        backend,
    })
}

/// Parses plain-text `pactl list sources` output (PulseAudio < 15.99 fallback).
pub fn parse_pactl_text_sources(
    stdout: &str,
    defaults: &PactlDefaults,
    backend: AudioBackendKind,
) -> AudioDeviceList {
    let default_monitor = defaults
        .default_sink
        .as_ref()
        .map(|sink| format!("{sink}.monitor"));

    let mut microphone = Vec::new();
    let mut system = Vec::new();

    let mut cur_name: Option<String> = None;
    let mut cur_desc: Option<String> = None;
    let mut cur_monitor_of: Option<String> = None;

    let flush = |name: Option<String>,
                 desc: Option<String>,
                 monitor_of: Option<String>,
                 mic: &mut Vec<AudioDevice>,
                 sys: &mut Vec<AudioDevice>| {
        let Some(name) = name else {
            return;
        };
        if name.is_empty() || name.len() > 512 || name.starts_with('@') || name.contains('\0') {
            return;
        }
        let is_monitor = name.ends_with(".monitor")
            || monitor_of
                .as_deref()
                .is_some_and(|v| !v.is_empty() && !v.eq_ignore_ascii_case("n/a"));
        let label = desc
            .filter(|d| !d.is_empty() && !d.eq_ignore_ascii_case("(null)"))
            .unwrap_or_else(|| name.clone());
        let is_default = if is_monitor {
            default_monitor.as_deref() == Some(name.as_str())
        } else {
            defaults.default_source.as_deref() == Some(name.as_str())
        };
        let dev = AudioDevice {
            id: name,
            label: label.chars().take(256).collect(),
            is_default,
            is_virtual: false,
            available: true,
        };
        if is_monitor {
            sys.push(dev);
        } else {
            mic.push(dev);
        }
    };

    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("Source #") {
            flush(
                cur_name.take(),
                cur_desc.take(),
                cur_monitor_of.take(),
                &mut microphone,
                &mut system,
            );
            continue;
        }
        if let Some(v) = trimmed.strip_prefix("Name:") {
            cur_name = Some(v.trim().to_owned());
        } else if let Some(v) = trimmed.strip_prefix("Description:") {
            cur_desc = Some(v.trim().to_owned());
        } else if let Some(v) = trimmed.strip_prefix("Monitor of Sink:") {
            cur_monitor_of = Some(v.trim().to_owned());
        }
    }
    flush(
        cur_name.take(),
        cur_desc.take(),
        cur_monitor_of.take(),
        &mut microphone,
        &mut system,
    );

    AudioDeviceList {
        microphone,
        system,
        backend,
    }
}

/// Parses `arecord -L` output as an ALSA-only fallback when PipeWire/PulseAudio is absent.
pub fn parse_arecord_devices(stdout: &str) -> AudioDeviceList {
    let mut microphone = Vec::new();
    let mut current_id: Option<String> = None;
    let mut current_desc: Vec<String> = Vec::new();

    let flush = |id: Option<String>, desc: &mut Vec<String>, out: &mut Vec<AudioDevice>| {
        let Some(id) = id else {
            desc.clear();
            return;
        };
        if id == "null" || id.starts_with("discard") || id.starts_with("oss") {
            desc.clear();
            return;
        }
        let label = if desc.is_empty() {
            id.clone()
        } else {
            desc.join(" — ").chars().take(256).collect()
        };
        out.push(AudioDevice {
            is_default: id == "default" || id == "pulse" || id == "pipewire",
            id: format!("alsa:{id}"),
            label,
            is_virtual: false,
            available: true,
        });
        desc.clear();
    };

    for line in stdout.lines() {
        if line.is_empty() {
            continue;
        }
        if !line.starts_with(char::is_whitespace) {
            flush(current_id.take(), &mut current_desc, &mut microphone);
            current_id = Some(line.trim().to_owned());
        } else if current_id.is_some() {
            let part = line.trim();
            if !part.is_empty() {
                current_desc.push(part.to_owned());
            }
        }
    }
    flush(current_id.take(), &mut current_desc, &mut microphone);

    AudioDeviceList {
        microphone,
        system: Vec::new(),
        backend: AudioBackendKind::Alsa,
    }
}

/// Interprets a single stderr diagnostic line from `parec --verbose`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ParecDiagnostic {
    DeviceMoved(String),
    Suspended,
    Resumed,
    Other,
}

pub fn parse_parec_diagnostic_line(line: &str) -> ParecDiagnostic {
    let trimmed = line.trim();
    if let Some(idx) = trimmed.find("Stream moved to device ") {
        let rest = &trimmed[idx + "Stream moved to device ".len()..];
        let device = rest
            .split(|c: char| c.is_whitespace() || c == '(' || c == ',')
            .next()
            .unwrap_or("")
            .trim()
            .to_owned();
        return ParecDiagnostic::DeviceMoved(device);
    }
    if trimmed.contains("Stream suspended") {
        return ParecDiagnostic::Suspended;
    }
    if trimmed.contains("Stream started") || trimmed.contains("Stream resumed") {
        return ParecDiagnostic::Resumed;
    }
    ParecDiagnostic::Other
}

#[cfg(target_os = "linux")]
mod imp {
    use std::io::{BufRead, BufReader, Read};
    use std::os::fd::AsRawFd;
    use std::process::{Child, ChildStdout, Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, Instant};

    use super::{
        parse_arecord_devices, parse_pactl_info, parse_pactl_json_sources,
        parse_pactl_text_sources, parse_parec_diagnostic_line, PactlDefaults, ParecDiagnostic,
    };
    use crate::audio::dsp::InputFormat;
    use crate::audio::manager::{AudioBackend, CaptureRead, CaptureStream, HotplugHandle};
    use crate::audio::{AudioBackendKind, AudioDeviceList, AudioTrack, DEFAULT_DEVICE_ID};

    pub struct LinuxBackend;

    impl LinuxBackend {
        pub fn new() -> Self {
            Self
        }

        fn pactl_defaults() -> PactlDefaults {
            let output = Command::new("pactl")
                .arg("info")
                .env("LC_ALL", "C")
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output();
            match output {
                Ok(out) if out.status.success() => {
                    parse_pactl_info(&String::from_utf8_lossy(&out.stdout))
                }
                _ => PactlDefaults::default(),
            }
        }

        fn detect_backend(defaults: &PactlDefaults) -> AudioBackendKind {
            if defaults
                .server_name
                .as_deref()
                .is_some_and(|s| s.to_ascii_lowercase().contains("pipewire"))
            {
                AudioBackendKind::PipeWire
            } else {
                AudioBackendKind::PulseAudio
            }
        }

        fn list_pulse_devices() -> Result<(AudioDeviceList, PactlDefaults), String> {
            let defaults = Self::pactl_defaults();
            let backend = Self::detect_backend(&defaults);

            // Primary: PulseAudio >= 15.99 / PipeWire JSON output.
            if let Ok(out) = Command::new("pactl")
                .args(["--format=json", "list", "sources"])
                .env("LC_ALL", "C")
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
            {
                if out.status.success() {
                    if let Ok(list) = parse_pactl_json_sources(
                        &String::from_utf8_lossy(&out.stdout),
                        &defaults,
                        backend,
                    ) {
                        return Ok((list, defaults));
                    }
                }
            }

            // Fallback: PulseAudio < 15.99 plain-text output.
            let text_out = Command::new("pactl")
                .args(["list", "sources"])
                .env("LC_ALL", "C")
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                .map_err(|_| "Утилита pactl недоступна.".to_owned())?;
            if !text_out.status.success() {
                return Err("Не удалось получить список аудиоустройств через pactl.".to_owned());
            }
            let list = parse_pactl_text_sources(
                &String::from_utf8_lossy(&text_out.stdout),
                &defaults,
                backend,
            );
            Ok((list, defaults))
        }

        fn list_alsa_devices() -> Result<AudioDeviceList, String> {
            let out = Command::new("arecord")
                .arg("-L")
                .env("LC_ALL", "C")
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                .map_err(|_| "Аудиосистема Linux (PipeWire/PulseAudio/ALSA) недоступна.".to_owned())?;
            if !out.status.success() {
                return Err("Не удалось получить список устройств ALSA.".to_owned());
            }
            Ok(parse_arecord_devices(&String::from_utf8_lossy(&out.stdout)))
        }

        fn resolve_pulse_target(track: AudioTrack, device_id: &str) -> Result<String, String> {
            let requested = device_id.trim();
            if !requested.is_empty() && requested != DEFAULT_DEVICE_ID {
                return Ok(requested.to_owned());
            }

            let (list, defaults) = Self::list_pulse_devices()?;
            match track {
                AudioTrack::Microphone => {
                    if let Some(src) = defaults
                        .default_source
                        .filter(|s| !s.ends_with(".monitor"))
                    {
                        return Ok(src);
                    }
                    if let Some(first) = list.microphone.iter().find(|d| d.is_default).or(list.microphone.first()) {
                        return Ok(first.id.clone());
                    }
                    Ok("@DEFAULT_SOURCE@".to_owned())
                }
                AudioTrack::System => {
                    if let Some(sink) = defaults.default_sink {
                        let monitor = format!("{sink}.monitor");
                        if list.system.iter().any(|d| d.id == monitor) {
                            return Ok(monitor);
                        }
                    }
                    if let Some(first) = list.system.iter().find(|d| d.is_default).or(list.system.first()) {
                        return Ok(first.id.clone());
                    }
                    Ok("@DEFAULT_MONITOR@".to_owned())
                }
            }
        }
    }

    struct ChildCaptureStream {
        child: Child,
        stdout: Option<ChildStdout>,
        stderr_thread: Option<JoinHandle<()>>,
        format: InputFormat,
        resolved_id: String,
        suspended: Arc<AtomicBool>,
        moved_device: Arc<Mutex<Option<String>>>,
        stopped: bool,
    }

    impl ChildCaptureStream {
        fn open_parec(device: &str) -> Result<Self, String> {
            // Capture at 48 kHz stereo S16LE so our DSP pipeline handles high-quality
            // downmix, anti-aliased resampling to 16 kHz, 80 Hz HPF, and soft limiting.
            let format = InputFormat::PCM_48K_STEREO;
            let mut cmd = Command::new("parec");
            cmd.args([
                "--raw",
                "--verbose",
                "--format=s16le",
                "--rate=48000",
                "--channels=2",
                "--latency-msec=20",
                "--process-time-msec=10",
            ]);
            if !device.is_empty() && device != DEFAULT_DEVICE_ID {
                cmd.arg(format!("--device={device}"));
            }
            let mut child = cmd
                .env("LC_ALL", "C")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|_| "Не удалось запустить parec для захвата звука.".to_owned())?;

            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            let suspended = Arc::new(AtomicBool::new(false));
            let moved_device = Arc::new(Mutex::new(None));

            let stderr_thread = stderr.map(|err_pipe| {
                let susp = suspended.clone();
                let moved = moved_device.clone();
                thread::Builder::new()
                    .name("replika-parec-diag".into())
                    .spawn(move || {
                        let reader = BufReader::new(err_pipe);
                        for line in reader.lines().map_while(Result::ok) {
                            match parse_parec_diagnostic_line(&line) {
                                ParecDiagnostic::DeviceMoved(dev) => {
                                    // Stream moved (e.g. Bluetooth HFP/A2DP or default switch):
                                    // DO NOT kill the stream; record the new device cleanly.
                                    *moved.lock().expect("parec moved lock") = Some(dev);
                                }
                                ParecDiagnostic::Suspended => {
                                    susp.store(true, Ordering::Release);
                                }
                                ParecDiagnostic::Resumed => {
                                    susp.store(false, Ordering::Release);
                                }
                                ParecDiagnostic::Other => {}
                            }
                        }
                    })
                    .ok()
            }).flatten();

            Ok(Self {
                child,
                stdout,
                stderr_thread,
                format,
                resolved_id: device.to_owned(),
                suspended,
                moved_device,
                stopped: false,
            })
        }

        fn open_alsa(device: &str) -> Result<Self, String> {
            let format = InputFormat::PCM_16K_MONO;
            let alsa_dev = device.strip_prefix("alsa:").unwrap_or("default");
            let mut child = Command::new("arecord")
                .args(["-q", "-t", "raw", "-f", "S16_LE", "-r", "16000", "-c", "1", "-D", alsa_dev])
                .env("LC_ALL", "C")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|_| "Не удалось запустить arecord для захвата звука.".to_owned())?;
            let stdout = child.stdout.take();
            Ok(Self {
                child,
                stdout,
                stderr_thread: None,
                format,
                resolved_id: format!("alsa:{alsa_dev}"),
                suspended: Arc::new(AtomicBool::new(false)),
                moved_device: Arc::new(Mutex::new(None)),
                stopped: false,
            })
        }
    }

    impl CaptureStream for ChildCaptureStream {
        fn format(&self) -> InputFormat {
            self.format
        }

        fn resolved_device_id(&self) -> &str {
            &self.resolved_id
        }

        fn read_chunk(&mut self, buf: &mut [u8], stop: &AtomicBool) -> CaptureRead {
            if stop.load(Ordering::Acquire) || self.stopped {
                return CaptureRead::Eof;
            }
            // Report non-fatal device move notifications so the manager can update UI state.
            if let Some(new_dev) = self.moved_device.lock().expect("parec moved lock").take() {
                if !new_dev.is_empty() {
                    self.resolved_id = new_dev.clone();
                }
                return CaptureRead::DeviceMoved((!new_dev.is_empty()).then_some(new_dev));
            }

            let Some(stdout) = self.stdout.as_mut() else {
                return CaptureRead::Eof;
            };

            // Poll with 50 ms timeout so stop signals and SUSPENDED sinks never hang.
            let mut pfd = libc::pollfd {
                fd: stdout.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            let rc = unsafe { libc::poll(&mut pfd, 1, 50) };
            if stop.load(Ordering::Acquire) {
                return CaptureRead::Eof;
            }
            if rc == 0 {
                // No bytes arrived within 50 ms (common when sink is SUSPENDED or quiet).
                // Never treat this as a fatal error.
                return CaptureRead::Suspended;
            }
            if rc < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    return CaptureRead::Suspended;
                }
                return CaptureRead::Error("Ошибка ожидания аудиопотока.".into());
            }
            if (pfd.revents & (libc::POLLERR | libc::POLLNVAL)) != 0 {
                return CaptureRead::Error("Канал захвата звука закрылся с ошибкой.".into());
            }

            match stdout.read(buf) {
                Ok(0) => CaptureRead::Eof,
                Ok(n) => {
                    self.suspended.store(false, Ordering::Release);
                    CaptureRead::Data(n)
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => CaptureRead::Suspended,
                Err(_) => CaptureRead::Error("Поток захвата звука прервался.".into()),
            }
        }

        fn stop(&mut self) {
            if self.stopped {
                return;
            }
            self.stopped = true;
            self.stdout = None;
            let _ = self.child.kill();
            let _ = self.child.wait();
            if let Some(handle) = self.stderr_thread.take() {
                let _ = handle.join();
            }
        }
    }

    impl Drop for ChildCaptureStream {
        fn drop(&mut self) {
            self.stop();
        }
    }

    impl AudioBackend for LinuxBackend {
        fn kind(&self) -> AudioBackendKind {
            let defaults = Self::pactl_defaults();
            if defaults.server_name.is_some() {
                Self::detect_backend(&defaults)
            } else {
                AudioBackendKind::Alsa
            }
        }

        fn list_devices(&self) -> Result<AudioDeviceList, String> {
            match Self::list_pulse_devices() {
                Ok((list, _)) => Ok(list),
                Err(_) => Self::list_alsa_devices(),
            }
        }

        fn open_capture(
            &self,
            track: AudioTrack,
            device_id: &str,
        ) -> Result<Box<dyn CaptureStream>, String> {
            if device_id.starts_with("alsa:") {
                if track == AudioTrack::System {
                    return Err("Системный звук недоступен в режиме ALSA без PipeWire/PulseAudio.".into());
                }
                return Ok(Box::new(ChildCaptureStream::open_alsa(device_id)?));
            }
            match Self::resolve_pulse_target(track, device_id) {
                Ok(target) => Ok(Box::new(ChildCaptureStream::open_parec(&target)?)),
                Err(pulse_err) => {
                    if track == AudioTrack::Microphone {
                        ChildCaptureStream::open_alsa("alsa:default")
                            .map(|s| Box::new(s) as Box<dyn CaptureStream>)
                            .map_err(|_| pulse_err)
                    } else {
                        Err(pulse_err)
                    }
                }
            }
        }

        fn start_hotplug_watcher(
            &self,
            on_change: Box<dyn Fn() + Send + Sync>,
        ) -> Option<HotplugHandle> {
            let stop = Arc::new(AtomicBool::new(false));
            let stop_flag = stop.clone();
            let child_slot: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));
            let child_killer = child_slot.clone();

            let handle = thread::Builder::new()
                .name("replika-audio-hotplug".into())
                .spawn(move || {
                    let mut child = match Command::new("pactl")
                        .arg("subscribe")
                        .env("LC_ALL", "C")
                        .stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::null())
                        .spawn()
                    {
                        Ok(c) => c,
                        Err(_) => return,
                    };
                    let Some(stdout) = child.stdout.take() else {
                        let _ = child.kill();
                        let _ = child.wait();
                        return;
                    };
                    *child_slot.lock().expect("hotplug child lock") = Some(child);

                    let mut reader = BufReader::new(stdout);
                    let mut line = String::new();
                    let mut last_notify = Instant::now() - Duration::from_secs(1);

                    while !stop_flag.load(Ordering::Acquire) {
                        line.clear();
                        match reader.read_line(&mut line) {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {
                                let relevant = line.contains(" on source ")
                                    || line.contains(" on sink ")
                                    || line.contains(" on server ")
                                    || line.contains(" on card ");
                                if relevant && last_notify.elapsed() >= Duration::from_millis(250) {
                                    last_notify = Instant::now();
                                    on_change();
                                }
                            }
                        }
                    }
                    if let Some(mut c) = child_slot.lock().expect("hotplug child lock").take() {
                        let _ = c.kill();
                        let _ = c.wait();
                    }
                })
                .ok()?;

            Some(HotplugHandle::with_cleanup(
                stop,
                handle,
                Box::new(move || {
                    if let Some(mut c) = child_killer.lock().expect("hotplug child lock").take() {
                        let _ = c.kill();
                        let _ = c.wait();
                    }
                }),
            ))
        }
    }
}

#[cfg(target_os = "linux")]
pub use imp::LinuxBackend;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pactl_info_defaults() {
        let info = r#"
Server Name: PulseAudio (on PipeWire 1.0.5)
Default Sink: alsa_output.pci-0000_00_1f.3.analog-stereo
Default Source: alsa_input.usb-Blue_Microphones-00.mono-fallback
"#;
        let parsed = parse_pactl_info(info);
        assert_eq!(
            parsed.default_sink.as_deref(),
            Some("alsa_output.pci-0000_00_1f.3.analog-stereo")
        );
        assert_eq!(
            parsed.default_source.as_deref(),
            Some("alsa_input.usb-Blue_Microphones-00.mono-fallback")
        );
        assert!(parsed.server_name.unwrap().contains("PipeWire"));
    }

    #[test]
    fn classifies_monitor_of_sink_and_monitor_source_correctly() {
        let json = r#"[
            {
                "name": "alsa_input.usb-mic",
                "description": "USB Microphone",
                "monitor_of_sink": "n/a",
                "properties": { "device.description": "USB Mic" }
            },
            {
                "name": "alsa_output.hdmi.monitor",
                "description": "Monitor of HDMI",
                "monitor_of_sink": "alsa_output.hdmi"
            },
            {
                "name": "pw_virtual_loopback",
                "description": "Virtual Monitor",
                "monitor_source": 42,
                "properties": { "device.class": "monitor" }
            }
        ]"#;
        let defaults = PactlDefaults {
            default_source: Some("alsa_input.usb-mic".into()),
            default_sink: Some("alsa_output.hdmi".into()),
            server_name: Some("PipeWire".into()),
        };
        let list = parse_pactl_json_sources(json, &defaults, AudioBackendKind::PipeWire).unwrap();
        assert_eq!(list.microphone.len(), 1);
        assert_eq!(list.microphone[0].id, "alsa_input.usb-mic");
        assert!(list.microphone[0].is_default);
        assert_eq!(list.system.len(), 2);
        assert_eq!(list.system[0].id, "alsa_output.hdmi.monitor");
        assert!(list.system[0].is_default);
        assert_eq!(list.system[1].id, "pw_virtual_loopback");
    }

    #[test]
    fn parses_legacy_pactl_text_sources_for_pulseaudio_lt_15_99() {
        let text = r#"
Source #0
	State: SUSPENDED
	Name: alsa_output.pci.analog-stereo.monitor
	Description: Monitor of Built-in Audio Analog Stereo
	Monitor of Sink: alsa_output.pci.analog-stereo

Source #1
	State: RUNNING
	Name: alsa_input.pci.analog-stereo
	Description: Built-in Audio Analog Stereo
	Monitor of Sink: n/a
"#;
        let defaults = PactlDefaults {
            default_source: Some("alsa_input.pci.analog-stereo".into()),
            default_sink: Some("alsa_output.pci.analog-stereo".into()),
            server_name: None,
        };
        let list = parse_pactl_text_sources(text, &defaults, AudioBackendKind::PulseAudio);
        assert_eq!(list.microphone.len(), 1);
        assert_eq!(list.microphone[0].id, "alsa_input.pci.analog-stereo");
        assert!(list.microphone[0].is_default);
        assert_eq!(list.system.len(), 1);
        assert_eq!(list.system[0].id, "alsa_output.pci.analog-stereo.monitor");
        assert!(list.system[0].is_default);
    }

    #[test]
    fn parses_arecord_fallback_devices() {
        let output = "null\n    Discard all samples\ndefault\n    Default ALSA Output\nhw:CARD=PCH,DEV=0\n    HDA Intel PCH, ALC256 Analog\n";
        let list = parse_arecord_devices(output);
        assert_eq!(list.backend, AudioBackendKind::Alsa);
        assert_eq!(list.microphone.len(), 2);
        assert_eq!(list.microphone[0].id, "alsa:default");
        assert!(list.microphone[0].is_default);
        assert_eq!(list.microphone[1].id, "alsa:hw:CARD=PCH,DEV=0");
    }

    #[test]
    fn parses_parec_stream_moved_and_suspended_diagnostics() {
        assert_eq!(
            parse_parec_diagnostic_line(
                "Stream moved to device bluez_input.11_22_33_44_55_66.headset-head-unit (42)."
            ),
            ParecDiagnostic::DeviceMoved("bluez_input.11_22_33_44_55_66.headset-head-unit".into())
        );
        assert_eq!(
            parse_parec_diagnostic_line("Stream suspended."),
            ParecDiagnostic::Suspended
        );
        assert_eq!(
            parse_parec_diagnostic_line("Stream resumed."),
            ParecDiagnostic::Resumed
        );
    }
}
