//! Cross-platform native audio subsystem for Replika Desktop (`apps/desktop`).
//!
//! Provides:
//! - Public facade `audio::Host` managed as Tauri state
//! - Shared serializable types (`AudioTrack`, `AudioDevice`, `TrackMode`, `TrackState`, `AudioLevel`)
//! - Virtual `"default"` device («Системное по умолчанию»)
//! - Binary local IPC pipe (Unix domain socket on Unix, named pipe on Windows) streaming
//!   640-byte 20 ms PCM S16LE @ 16 kHz frames to the Node sidecar ONLY when `capture_allowed` is true
//! - Tauri events: `audio-devices-changed`, `audio-state-changed`, `audio-level`

pub mod dsp;
pub mod linux;
pub mod macos;
pub mod manager;
pub mod windows;

use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, WebviewWindow};

use crate::audio::dsp::{FRAME_BYTES, NUM_SPECTRUM_BANDS};
use crate::audio::manager::{AudioBackend, AudioEventObserver, AudioManager, PcmFrameSink};
use crate::sidecar::Failure;

/// Virtual device ID that always tracks the OS default microphone / system output.
pub const DEFAULT_DEVICE_ID: &str = "default";
/// Localized label for the virtual default device.
pub const DEFAULT_DEVICE_LABEL: &str = "Системное по умолчанию";

/// Binary PCM IPC packet magic: ASCII `"RPKA"`.
pub const PCM_PACKET_MAGIC: [u8; 4] = *b"RPKA";
/// Binary PCM IPC packet header size: 4-byte magic + 1-byte track + 1-byte flags + 2-byte LE length.
pub const PCM_PACKET_HEADER_LEN: usize = 8;

/// Tauri event emitted when audio devices are added, removed, or default changes.
pub const EVENT_DEVICES_CHANGED: &str = "audio-devices-changed";
/// Tauri event emitted when a track changes mode, device, or error/suspended state.
pub const EVENT_STATE_CHANGED: &str = "audio-state-changed";
/// Tauri event emitted every ~50 ms with live RMS + peak + 8-band spectrum.
pub const EVENT_LEVEL: &str = "audio-level";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AudioTrack {
    Microphone,
    System,
}

impl AudioTrack {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Microphone => "microphone",
            Self::System => "system",
        }
    }

    pub fn wire_id(self) -> u8 {
        match self {
            Self::Microphone => 1,
            Self::System => 2,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AudioBackendKind {
    PipeWire,
    PulseAudio,
    Alsa,
    Wasapi,
    CoreAudio,
    Unsupported,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TrackMode {
    Off,
    LocalPreview,
    Streaming,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevice {
    pub id: String,
    pub label: String,
    pub is_default: bool,
    pub is_virtual: bool,
    pub available: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceList {
    pub microphone: Vec<AudioDevice>,
    pub system: Vec<AudioDevice>,
    pub backend: AudioBackendKind,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackState {
    pub track: AudioTrack,
    pub mode: TrackMode,
    pub selected_device_id: String,
    pub resolved_device_id: Option<String>,
    pub suspended: bool,
    pub fallback_active: bool,
    pub last_error: Option<String>,
    pub frames_captured: u64,
    pub frames_dropped: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioLevel {
    pub track: AudioTrack,
    pub rms: f32,
    pub peak: f32,
    pub bands: [f32; NUM_SPECTRUM_BANDS],
    pub mode: TrackMode,
    pub suspended: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioStatus {
    pub backend: AudioBackendKind,
    pub streaming_allowed: bool,
    pub microphone: TrackState,
    pub system: TrackState,
}

/// Encodes one 640-byte PCM frame into the 648-byte binary IPC packet.
pub fn encode_pcm_packet(track: AudioTrack, pcm: &[u8; FRAME_BYTES]) -> [u8; PCM_PACKET_HEADER_LEN + FRAME_BYTES] {
    let mut packet = [0u8; PCM_PACKET_HEADER_LEN + FRAME_BYTES];
    packet[0..4].copy_from_slice(&PCM_PACKET_MAGIC);
    packet[4] = track.wire_id();
    packet[5] = 0; // flags
    let len = (FRAME_BYTES as u16).to_le_bytes();
    packet[6] = len[0];
    packet[7] = len[1];
    packet[PCM_PACKET_HEADER_LEN..].copy_from_slice(pcm);
    packet
}

/// Local binary PCM IPC server (Unix domain socket on Unix; Win32 Named Pipe on Windows).
struct PcmPipeServer {
    path: String,
    #[cfg(unix)]
    socket_dir: Option<std::path::PathBuf>,
    stop: Arc<AtomicBool>,
    #[cfg(unix)]
    client: Arc<Mutex<Option<std::os::unix::net::UnixStream>>>,
    #[cfg(target_os = "windows")]
    client: Arc<Mutex<Option<win_pipe::PipeHandle>>>,
    #[cfg(not(any(unix, target_os = "windows")))]
    client: Arc<Mutex<Option<std::fs::File>>>,
    accept_thread: Mutex<Option<JoinHandle<()>>>,
}

#[cfg(target_os = "windows")]
mod win_pipe {
    use std::ffi::c_void;
    use std::ptr;

    pub type Handle = *mut c_void;
    pub const INVALID_HANDLE_VALUE: Handle = (-1isize) as Handle;
    pub const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
    pub const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
    pub const PIPE_WAIT: u32 = 0x0000_0000;
    pub const ERROR_PIPE_CONNECTED: u32 = 535;
    pub const GENERIC_READ: u32 = 0x8000_0000;
    pub const OPEN_EXISTING: u32 = 3;

    #[link(name = "kernel32")]
    extern "system" {
        pub fn CreateNamedPipeW(
            lp_name: *const u16,
            dw_open_mode: u32,
            dw_pipe_mode: u32,
            n_max_instances: u32,
            n_out_buffer_size: u32,
            n_in_buffer_size: u32,
            n_default_time_out: u32,
            lp_security_attributes: *mut c_void,
        ) -> Handle;
        pub fn ConnectNamedPipe(h_named_pipe: Handle, lp_overlapped: *mut c_void) -> i32;
        pub fn DisconnectNamedPipe(h_named_pipe: Handle) -> i32;
        pub fn WriteFile(
            h_file: Handle,
            lp_buffer: *const u8,
            n_number_of_bytes_to_write: u32,
            lp_number_of_bytes_written: *mut u32,
            lp_overlapped: *mut c_void,
        ) -> i32;
        pub fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *mut c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: Handle,
        ) -> Handle;
        pub fn CloseHandle(h_object: Handle) -> i32;
        pub fn GetLastError() -> u32;
    }

    pub fn to_utf16_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub struct PipeHandle(pub Handle);
    unsafe impl Send for PipeHandle {}

    impl PipeHandle {
        pub fn write_all(&mut self, data: &[u8]) -> bool {
            let mut offset = 0usize;
            while offset < data.len() {
                let mut written = 0u32;
                let ok = unsafe {
                    WriteFile(
                        self.0,
                        data.as_ptr().add(offset),
                        (data.len() - offset) as u32,
                        &mut written,
                        ptr::null_mut(),
                    )
                };
                if ok == 0 || written == 0 {
                    return false;
                }
                offset += written as usize;
            }
            true
        }
    }

    impl Drop for PipeHandle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    let _ = DisconnectNamedPipe(self.0);
                    let _ = CloseHandle(self.0);
                }
                self.0 = INVALID_HANDLE_VALUE;
            }
        }
    }
}

impl PcmPipeServer {
    #[cfg(unix)]
    fn start() -> Option<Arc<Self>> {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        use std::os::unix::net::UnixListener;

        let base_dir = std::env::var_os("XDG_RUNTIME_DIR")
            .map(std::path::PathBuf::from)
            .filter(|p| p.is_dir())
            .unwrap_or_else(std::env::temp_dir);
        let pid = std::process::id();
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        // Create a dedicated 0700 directory before binding the socket to avoid TOCTOU in /tmp.
        let socket_dir = base_dir.join(format!("replika-audio-{pid}-{nonce:x}"));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&socket_dir)
            .ok()?;
        if std::fs::set_permissions(&socket_dir, std::fs::Permissions::from_mode(0o700)).is_err() {
            let _ = std::fs::remove_dir_all(&socket_dir);
            return None;
        }
        let socket_path = socket_dir.join("audio.sock");

        let listener = match UnixListener::bind(&socket_path) {
            Ok(l) => l,
            Err(_) => {
                let _ = std::fs::remove_dir_all(&socket_dir);
                return None;
            }
        };
        if std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600)).is_err() {
            drop(listener);
            let _ = std::fs::remove_dir_all(&socket_dir);
            return None;
        }
        let _ = listener.set_nonblocking(true);

        let path_str = socket_path.to_string_lossy().into_owned();
        let stop = Arc::new(AtomicBool::new(false));
        let client: Arc<Mutex<Option<std::os::unix::net::UnixStream>>> = Arc::new(Mutex::new(None));

        let stop_flag = stop.clone();
        let client_slot = client.clone();
        let handle = match thread::Builder::new()
            .name("replika-audio-ipc".into())
            .spawn(move || {
                while !stop_flag.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_write_timeout(Some(std::time::Duration::from_millis(50)));
                            *client_slot.lock().expect("audio ipc client lock") = Some(stream);
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(std::time::Duration::from_millis(25));
                        }
                        Err(_) => break,
                    }
                }
            }) {
            Ok(h) => h,
            Err(_) => {
                let _ = std::fs::remove_dir_all(&socket_dir);
                return None;
            }
        };

        Some(Arc::new(Self {
            path: path_str,
            socket_dir: Some(socket_dir),
            stop,
            client,
            accept_thread: Mutex::new(Some(handle)),
        }))
    }

    #[cfg(target_os = "windows")]
    fn start() -> Option<Arc<Self>> {
        let pid = std::process::id();
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = format!(r"\\.\pipe\replika-audio-{pid}-{nonce:x}");
        let stop = Arc::new(AtomicBool::new(false));
        let client: Arc<Mutex<Option<win_pipe::PipeHandle>>> = Arc::new(Mutex::new(None));

        let stop_flag = stop.clone();
        let client_slot = client.clone();
        let pipe_name = path.clone();
        let handle = thread::Builder::new()
            .name("replika-audio-ipc".into())
            .spawn(move || {
                let wide = win_pipe::to_utf16_null(&pipe_name);
                while !stop_flag.load(Ordering::Acquire) {
                    let h = unsafe {
                        win_pipe::CreateNamedPipeW(
                            wide.as_ptr(),
                            win_pipe::PIPE_ACCESS_DUPLEX,
                            win_pipe::PIPE_TYPE_BYTE | win_pipe::PIPE_WAIT,
                            1,
                            65_536,
                            0,
                            50,
                            std::ptr::null_mut(),
                        )
                    };
                    if h.is_null() || h == win_pipe::INVALID_HANDLE_VALUE {
                        thread::sleep(std::time::Duration::from_millis(100));
                        continue;
                    }
                    let connected = unsafe {
                        win_pipe::ConnectNamedPipe(h, std::ptr::null_mut()) != 0
                            || win_pipe::GetLastError() == win_pipe::ERROR_PIPE_CONNECTED
                    };
                    if stop_flag.load(Ordering::Acquire) || !connected {
                        unsafe {
                            let _ = win_pipe::CloseHandle(h);
                        }
                        if stop_flag.load(Ordering::Acquire) {
                            break;
                        }
                        continue;
                    }
                    *client_slot.lock().expect("audio ipc client lock") = Some(win_pipe::PipeHandle(h));
                    // Wait until the active client disconnects (send_frame clears the slot on error)
                    // or server shuts down, before creating the next pipe instance for reconnect.
                    while !stop_flag.load(Ordering::Acquire)
                        && client_slot.lock().expect("audio ipc client lock").is_some()
                    {
                        thread::sleep(std::time::Duration::from_millis(50));
                    }
                }
            })
            .ok()?;

        Some(Arc::new(Self {
            path,
            stop,
            client,
            accept_thread: Mutex::new(Some(handle)),
        }))
    }

    #[cfg(not(any(unix, target_os = "windows")))]
    fn start() -> Option<Arc<Self>> {
        None
    }

    fn path(&self) -> &str {
        &self.path
    }

    fn close(&self) {
        self.stop.store(true, Ordering::Release);
        *self.client.lock().expect("audio ipc client lock") = None;
        #[cfg(target_os = "windows")]
        {
            // Unblock a pending blocking ConnectNamedPipe call so the accept thread exits cleanly.
            let wide = win_pipe::to_utf16_null(&self.path);
            let wake = unsafe {
                win_pipe::CreateFileW(
                    wide.as_ptr(),
                    win_pipe::GENERIC_READ,
                    0,
                    std::ptr::null_mut(),
                    win_pipe::OPEN_EXISTING,
                    0,
                    std::ptr::null_mut(),
                )
            };
            if !wake.is_null() && wake != win_pipe::INVALID_HANDLE_VALUE {
                unsafe {
                    let _ = win_pipe::CloseHandle(wake);
                }
            }
        }
        if let Some(handle) = self.accept_thread.lock().expect("audio ipc thread lock").take() {
            let _ = handle.join();
        }
        #[cfg(unix)]
        {
            let _ = std::fs::remove_file(&self.path);
            if let Some(dir) = &self.socket_dir {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }
}

impl Drop for PcmPipeServer {
    fn drop(&mut self) {
        self.close();
    }
}

impl PcmFrameSink for PcmPipeServer {
    fn send_frame(&self, track: AudioTrack, pcm: &[u8; FRAME_BYTES]) -> bool {
        let packet = encode_pcm_packet(track, pcm);
        let mut guard = self.client.lock().expect("audio ipc client lock");
        let Some(stream) = guard.as_mut() else {
            return false;
        };
        #[cfg(target_os = "windows")]
        let ok = stream.write_all(&packet);
        #[cfg(not(target_os = "windows"))]
        let ok = stream.write_all(&packet).is_ok();
        if !ok {
            *guard = None;
            return false;
        }
        true
    }
}

struct NoopPcmSink;
impl PcmFrameSink for NoopPcmSink {
    fn send_frame(&self, _track: AudioTrack, _pcm: &[u8; FRAME_BYTES]) -> bool {
        false
    }
}

struct WindowObserver {
    window: WebviewWindow,
}

impl AudioEventObserver for WindowObserver {
    fn on_devices_changed(&self, devices: &AudioDeviceList) {
        let _ = self.window.emit(EVENT_DEVICES_CHANGED, devices);
    }

    fn on_state_changed(&self, state: &TrackState) {
        let _ = self.window.emit(EVENT_STATE_CHANGED, state);
    }

    fn on_level(&self, level: &AudioLevel) {
        let _ = self.window.emit(EVENT_LEVEL, level);
    }
}

fn default_platform_backend() -> Arc<dyn AudioBackend> {
    #[cfg(target_os = "linux")]
    {
        Arc::new(linux::LinuxBackend::new())
    }
    #[cfg(target_os = "windows")]
    {
        Arc::new(windows::WindowsBackend::new())
    }
    #[cfg(target_os = "macos")]
    {
        Arc::new(macos::MacOsBackend::new())
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        struct UnsupportedBackend;
        impl AudioBackend for UnsupportedBackend {
            fn kind(&self) -> AudioBackendKind {
                AudioBackendKind::Unsupported
            }
            fn list_devices(&self) -> Result<AudioDeviceList, String> {
                Err("Аудиозахват не поддерживается на этой платформе.".into())
            }
            fn open_capture(
                &self,
                _track: AudioTrack,
                _device_id: &str,
            ) -> Result<Box<dyn manager::CaptureStream>, String> {
                Err("Аудиозахват не поддерживается на этой платформе.".into())
            }
            fn start_hotplug_watcher(
                &self,
                _on_change: Box<dyn Fn() + Send + Sync>,
            ) -> Option<manager::HotplugHandle> {
                None
            }
        }
        Arc::new(UnsupportedBackend)
    }
}

/// Public Tauri-managed audio host facade.
#[derive(Clone)]
pub struct Host {
    manager: Arc<AudioManager>,
    ipc: Option<Arc<PcmPipeServer>>,
}

impl Host {
    pub fn new() -> Self {
        let ipc = PcmPipeServer::start();
        let sink: Arc<dyn PcmFrameSink> = match &ipc {
            Some(server) => server.clone(),
            None => Arc::new(NoopPcmSink),
        };
        let backend = default_platform_backend();
        let manager = AudioManager::new(backend, sink);
        Self { manager, ipc }
    }

    pub fn attach_window(&self, window: WebviewWindow) {
        self.manager.set_observer(Arc::new(WindowObserver { window }));
    }

    pub fn ipc_path(&self) -> Option<&str> {
        self.ipc.as_ref().map(|server| server.path())
    }

    pub fn list_devices(&self) -> Result<AudioDeviceList, Failure> {
        self.manager
            .list_devices()
            .map_err(|msg| Failure::new("audio-unavailable", msg))
    }

    pub fn select_device(&self, track: AudioTrack, device_id: String) -> Result<TrackState, Failure> {
        self.manager
            .select_device(track, device_id)
            .map_err(|msg| Failure::new("audio-unavailable", msg))
    }

    pub fn set_enabled(&self, track: AudioTrack, enabled: bool) -> Result<TrackState, Failure> {
        self.manager
            .set_enabled(track, enabled)
            .map_err(|msg| Failure::new("audio-unavailable", msg))
    }

    pub fn set_streaming_allowed(&self, allowed: bool) {
        self.manager.set_streaming_allowed(allowed);
    }

    pub fn check_level(&self, track: AudioTrack, device_id: &str) -> Result<AudioLevel, Failure> {
        self.manager
            .check_level(track, device_id)
            .map_err(|msg| Failure::new("audio-unavailable", msg))
    }

    pub fn status(&self) -> AudioStatus {
        self.manager.status()
    }

    pub fn stop_all(&self) {
        self.manager.stop_all();
    }

    pub fn close(&self) {
        self.manager.close();
        if let Some(ipc) = &self.ipc {
            ipc.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_pcm_ipc_packet_header_and_payload() {
        let mut pcm = [0u8; FRAME_BYTES];
        pcm[0] = 0x12;
        pcm[FRAME_BYTES - 1] = 0x34;
        let packet = encode_pcm_packet(AudioTrack::System, &pcm);
        assert_eq!(&packet[0..4], b"RPKA");
        assert_eq!(packet[4], 2);
        assert_eq!(packet[5], 0);
        assert_eq!(u16::from_le_bytes([packet[6], packet[7]]) as usize, FRAME_BYTES);
        assert_eq!(packet[8], 0x12);
        assert_eq!(packet[PCM_PACKET_HEADER_LEN + FRAME_BYTES - 1], 0x34);
    }
}
