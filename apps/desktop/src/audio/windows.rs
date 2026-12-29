#![allow(dead_code)]

//! Windows WASAPI capture & WASAPI Loopback (`AUDCLNT_STREAMFLAGS_LOOPBACK`) backend.
//!
//! Uses direct Win32 COM FFI so the desktop crate builds without external native
//! crate dependencies while providing native capture for both Microphone (`eCapture`)
//! and System Audio (`eRender` + `AUDCLNT_STREAMFLAGS_LOOPBACK`).

use crate::audio::dsp::{InputFormat, SampleFormat};

/// WASAPI stream flag enabling system-audio loopback on render endpoints.
pub const AUDCLNT_STREAMFLAGS_LOOPBACK: u32 = 0x0002_0000;
/// WASAPI buffer flag indicating silence (buffer contents should be treated as zeros).
pub const AUDCLNT_BUFFERFLAGS_SILENT: u32 = 0x0000_0002;
/// `WAVE_FORMAT_PCM`
pub const WAVE_FORMAT_PCM: u16 = 1;
/// `WAVE_FORMAT_IEEE_FLOAT`
pub const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
/// `WAVE_FORMAT_EXTENSIBLE`
pub const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Guid {
    pub data1: u32,
    pub data2: u16,
    pub data3: u16,
    pub data4: [u8; 8],
}

/// Exact Win32 `WAVEFORMATEX` ABI layout (18 bytes, packed(1) per `mmreg.h`).
#[repr(C, packed(1))]
#[derive(Clone, Copy, Debug)]
pub struct WaveFormatEx {
    pub format_tag: u16,
    pub channels: u16,
    pub samples_per_sec: u32,
    pub avg_bytes_per_sec: u32,
    pub block_align: u16,
    pub bits_per_sample: u16,
    pub cb_size: u16,
}

/// Exact Win32 `WAVEFORMATEXTENSIBLE` ABI layout (40 bytes, `SubFormat` at offset 24).
#[repr(C, packed(1))]
#[derive(Clone, Copy, Debug)]
pub struct WaveFormatExtensible {
    pub format: WaveFormatEx,
    pub valid_bits_per_sample: u16,
    pub channel_mask: u32,
    pub sub_format: Guid,
}

/// Maps a Windows `WAVEFORMATEX` header into our DSP `InputFormat`.
pub fn input_format_from_wave(
    format_tag: u16,
    channels: u16,
    sample_rate: u32,
    bits_per_sample: u16,
    is_float_extensible: bool,
) -> Option<InputFormat> {
    if channels == 0 || sample_rate == 0 {
        return None;
    }
    let sample_format = match format_tag {
        WAVE_FORMAT_PCM if bits_per_sample == 16 => SampleFormat::I16Le,
        WAVE_FORMAT_IEEE_FLOAT if bits_per_sample == 32 => SampleFormat::F32Le,
        WAVE_FORMAT_EXTENSIBLE if is_float_extensible && bits_per_sample == 32 => SampleFormat::F32Le,
        WAVE_FORMAT_EXTENSIBLE if !is_float_extensible && bits_per_sample == 16 => SampleFormat::I16Le,
        _ => return None,
    };
    Some(InputFormat {
        sample_rate,
        channels,
        sample_format,
    })
}

#[cfg(target_os = "windows")]
mod imp {
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;

    use super::{
        input_format_from_wave, Guid, WaveFormatEx, WaveFormatExtensible,
        AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_STREAMFLAGS_LOOPBACK, WAVE_FORMAT_EXTENSIBLE,
    };
    use crate::audio::dsp::InputFormat;
    use crate::audio::manager::{AudioBackend, CaptureRead, CaptureStream, HotplugHandle};
    use crate::audio::{AudioBackendKind, AudioDevice, AudioDeviceList, AudioTrack, DEFAULT_DEVICE_ID};

    type HResult = i32;
    const S_OK: HResult = 0;
    const S_FALSE: HResult = 1;
    const AUDCLNT_S_BUFFER_EMPTY: HResult = 0x0889_0001u32 as i32;
    const AUDCLNT_E_DEVICE_INVALIDATED: HResult = 0x8889_0004u32 as i32;
    const COINIT_MULTITHREADED: u32 = 0x0;
    const CLSCTX_ALL: u32 = 0x17;
    const E_RENDER: u32 = 0;
    const E_CAPTURE: u32 = 1;
    const E_CONSOLE: u32 = 0;
    const AUDCLNT_SHAREMODE_SHARED: u32 = 0;
    const DEVICE_STATE_ACTIVE: u32 = 0x0000_0001;

    const CLSID_MM_DEVICE_ENUMERATOR: Guid = Guid {
        data1: 0xBCDE_0395,
        data2: 0xE52F,
        data3: 0x467C,
        data4: [0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E],
    };
    const IID_IMM_DEVICE_ENUMERATOR: Guid = Guid {
        data1: 0xA956_64D2,
        data2: 0x9614,
        data3: 0x4F35,
        data4: [0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6],
    };
    const IID_IAUDIO_CLIENT: Guid = Guid {
        data1: 0x1CB9_AD4C,
        data2: 0xDBFA,
        data3: 0x4C32,
        data4: [0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2],
    };
    const IID_IAUDIO_CAPTURE_CLIENT: Guid = Guid {
        data1: 0xC8AD_BD64,
        data2: 0xE71E,
        data3: 0x48A0,
        data4: [0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17],
    };
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: Guid = Guid {
        data1: 0x0000_0003,
        data2: 0x0000,
        data3: 0x0010,
        data4: [0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71],
    };

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, coinit: u32) -> HResult;
        fn CoUninitialize();
        fn CoCreateInstance(
            rclsid: *const Guid,
            outer: *mut c_void,
            cls_context: u32,
            riid: *const Guid,
            ppv: *mut *mut c_void,
        ) -> HResult;
        fn CoTaskMemFree(pv: *mut c_void);
    }

    #[inline]
    unsafe fn vtable_entry(obj: *mut c_void, index: usize) -> *const c_void {
        let vtbl = *(obj as *const *const *const c_void);
        *vtbl.add(index)
    }

    unsafe fn com_release(obj: *mut c_void) {
        if !obj.is_null() {
            let release: extern "system" fn(*mut c_void) -> u32 =
                std::mem::transmute(vtable_entry(obj, 2));
            release(obj);
        }
    }

    fn utf16_ptr_to_string(ptr: *const u16) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        unsafe {
            while *ptr.add(len) != 0 {
                len += 1;
            }
            String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
        }
    }

    fn to_utf16_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Thread-scoped COM guard: always initialized and uninitialized on the exact same OS thread.
    struct ComGuard(bool);
    impl ComGuard {
        fn init() -> Self {
            let hr = unsafe { CoInitializeEx(ptr::null_mut(), COINIT_MULTITHREADED) };
            Self(hr == S_OK || hr == S_FALSE)
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    pub struct WindowsBackend;

    impl WindowsBackend {
        pub fn new() -> Self {
            Self
        }

        fn enumerate_flow(flow: u32) -> Result<Vec<AudioDevice>, String> {
            let _com = ComGuard::init();
            unsafe {
                let mut enumerator: *mut c_void = ptr::null_mut();
                let hr = CoCreateInstance(
                    &CLSID_MM_DEVICE_ENUMERATOR,
                    ptr::null_mut(),
                    CLSCTX_ALL,
                    &IID_IMM_DEVICE_ENUMERATOR,
                    &mut enumerator,
                );
                if hr < 0 || enumerator.is_null() {
                    return Err("Не удалось инициализировать WASAPI MMDeviceEnumerator.".into());
                }

                let get_default: extern "system" fn(*mut c_void, u32, u32, *mut *mut c_void) -> HResult =
                    std::mem::transmute(vtable_entry(enumerator, 4));
                let mut default_dev: *mut c_void = ptr::null_mut();
                let default_id = if get_default(enumerator, flow, E_CONSOLE, &mut default_dev) >= 0
                    && !default_dev.is_null()
                {
                    let id = read_device_id(default_dev);
                    com_release(default_dev);
                    id
                } else {
                    None
                };

                let enum_endpoints: extern "system" fn(*mut c_void, u32, u32, *mut *mut c_void) -> HResult =
                    std::mem::transmute(vtable_entry(enumerator, 3));
                let mut collection: *mut c_void = ptr::null_mut();
                let hr = enum_endpoints(enumerator, flow, DEVICE_STATE_ACTIVE, &mut collection);
                if hr < 0 || collection.is_null() {
                    com_release(enumerator);
                    return Err("Не удалось получить список устройств WASAPI.".into());
                }

                let get_count: extern "system" fn(*mut c_void, *mut u32) -> HResult =
                    std::mem::transmute(vtable_entry(collection, 3));
                let get_item: extern "system" fn(*mut c_void, u32, *mut *mut c_void) -> HResult =
                    std::mem::transmute(vtable_entry(collection, 4));

                let mut count = 0u32;
                let mut devices = Vec::new();
                if get_count(collection, &mut count) >= 0 {
                    for idx in 0..count.min(256) {
                        let mut device: *mut c_void = ptr::null_mut();
                        if get_item(collection, idx, &mut device) >= 0 && !device.is_null() {
                            if let Some(id) = read_device_id(device) {
                                let is_default = default_id.as_deref() == Some(id.as_str());
                                let label = if flow == E_CAPTURE {
                                    format!("WASAPI Микрофон #{}", idx + 1)
                                } else {
                                    format!("WASAPI Выход #{}", idx + 1)
                                };
                                devices.push(AudioDevice {
                                    id,
                                    label,
                                    is_default,
                                    is_virtual: false,
                                    available: true,
                                });
                            }
                            com_release(device);
                        }
                    }
                }

                com_release(collection);
                com_release(enumerator);
                Ok(devices)
            }
        }
    }

    unsafe fn read_device_id(device: *mut c_void) -> Option<String> {
        let get_id: extern "system" fn(*mut c_void, *mut *mut u16) -> HResult =
            std::mem::transmute(vtable_entry(device, 5));
        let mut raw_id: *mut u16 = ptr::null_mut();
        if get_id(device, &mut raw_id) >= 0 && !raw_id.is_null() {
            let id = utf16_ptr_to_string(raw_id);
            CoTaskMemFree(raw_id as *mut c_void);
            if !id.is_empty() {
                return Some(id);
            }
        }
        None
    }

    enum WasapiEvent {
        Data(Vec<u8>),
        Silence(usize),
        Suspended,
        Error(String),
    }

    /// Dedicated-thread WASAPI capture stream: COM is initialized and released on
    /// the exact same worker thread, and full WASAPI packets are buffered without truncation.
    struct WasapiCaptureStream {
        format: InputFormat,
        resolved_id: String,
        rx: mpsc::Receiver<WasapiEvent>,
        stop_flag: Arc<AtomicBool>,
        worker: Option<JoinHandle<()>>,
        pending: Vec<u8>,
        pending_offset: usize,
        pending_is_silence: bool,
    }

    impl WasapiCaptureStream {
        fn open(track: AudioTrack, device_id: &str) -> Result<Self, String> {
            let (init_tx, init_rx) = mpsc::sync_channel::<Result<(InputFormat, String), String>>(1);
            let (tx, rx) = mpsc::sync_channel::<WasapiEvent>(64);
            let stop_flag = Arc::new(AtomicBool::new(false));
            let worker_stop = stop_flag.clone();
            let requested = device_id.to_owned();

            let worker = thread::Builder::new()
                .name("replika-wasapi-capture".into())
                .spawn(move || {
                    // Strict single-thread COM lifetime: init here, uninit when thread exits.
                    let _com = ComGuard::init();
                    Self::run_com_thread(track, &requested, init_tx, tx, worker_stop);
                })
                .map_err(|_| "Не удалось запустить поток WASAPI.".to_owned())?;

            match init_rx.recv() {
                Ok(Ok((format, resolved_id))) => Ok(Self {
                    format,
                    resolved_id,
                    rx,
                    stop_flag,
                    worker: Some(worker),
                    pending: Vec::new(),
                    pending_offset: 0,
                    pending_is_silence: false,
                }),
                Ok(Err(err)) => {
                    stop_flag.store(true, Ordering::Release);
                    let _ = worker.join();
                    Err(err)
                }
                Err(_) => {
                    stop_flag.store(true, Ordering::Release);
                    let _ = worker.join();
                    Err("Поток WASAPI завершился при инициализации.".into())
                }
            }
        }

        fn run_com_thread(
            track: AudioTrack,
            device_id: &str,
            init_tx: mpsc::SyncSender<Result<(InputFormat, String), String>>,
            tx: mpsc::SyncSender<WasapiEvent>,
            stop: Arc<AtomicBool>,
        ) {
            let flow = match track {
                AudioTrack::Microphone => E_CAPTURE,
                AudioTrack::System => E_RENDER,
            };
            let stream_flags = match track {
                AudioTrack::Microphone => 0,
                AudioTrack::System => AUDCLNT_STREAMFLAGS_LOOPBACK,
            };

            unsafe {
                let mut enumerator: *mut c_void = ptr::null_mut();
                let hr = CoCreateInstance(
                    &CLSID_MM_DEVICE_ENUMERATOR,
                    ptr::null_mut(),
                    CLSCTX_ALL,
                    &IID_IMM_DEVICE_ENUMERATOR,
                    &mut enumerator,
                );
                if hr < 0 || enumerator.is_null() {
                    let _ = init_tx.send(Err("Не удалось создать WASAPI enumerator.".into()));
                    return;
                }

                let mut device: *mut c_void = ptr::null_mut();
                let hr = if device_id == DEFAULT_DEVICE_ID || device_id.is_empty() {
                    let get_default: extern "system" fn(*mut c_void, u32, u32, *mut *mut c_void) -> HResult =
                        std::mem::transmute(vtable_entry(enumerator, 4));
                    get_default(enumerator, flow, E_CONSOLE, &mut device)
                } else {
                    let get_device: extern "system" fn(*mut c_void, *const u16, *mut *mut c_void) -> HResult =
                        std::mem::transmute(vtable_entry(enumerator, 5));
                    let wide = to_utf16_null(device_id);
                    get_device(enumerator, wide.as_ptr(), &mut device)
                };
                com_release(enumerator);

                if hr < 0 || device.is_null() {
                    let _ = init_tx.send(Err("Выбранное WASAPI-устройство недоступно.".into()));
                    return;
                }
                let resolved_id = read_device_id(device).unwrap_or_else(|| device_id.to_owned());

                let activate: extern "system" fn(
                    *mut c_void,
                    *const Guid,
                    u32,
                    *mut c_void,
                    *mut *mut c_void,
                ) -> HResult = std::mem::transmute(vtable_entry(device, 3));
                let mut audio_client: *mut c_void = ptr::null_mut();
                let hr = activate(
                    device,
                    &IID_IAUDIO_CLIENT,
                    CLSCTX_ALL,
                    ptr::null_mut(),
                    &mut audio_client,
                );
                com_release(device);
                if hr < 0 || audio_client.is_null() {
                    let _ = init_tx.send(Err("Не удалось активировать IAudioClient.".into()));
                    return;
                }

                let get_mix_format: extern "system" fn(*mut c_void, *mut *mut WaveFormatEx) -> HResult =
                    std::mem::transmute(vtable_entry(audio_client, 8));
                let mut mix_fmt: *mut WaveFormatEx = ptr::null_mut();
                let hr = get_mix_format(audio_client, &mut mix_fmt);
                if hr < 0 || mix_fmt.is_null() {
                    com_release(audio_client);
                    let _ = init_tx.send(Err("Не удалось получить формат микшера WASAPI.".into()));
                    return;
                }

                // Read packed WAVEFORMATEX / WAVEFORMATEXTENSIBLE fields via read_unaligned.
                let wf = ptr::read_unaligned(mix_fmt);
                let format_tag = wf.format_tag;
                let channels = wf.channels;
                let samples_per_sec = wf.samples_per_sec;
                let bits_per_sample = wf.bits_per_sample;
                let is_float_ext = if format_tag == WAVE_FORMAT_EXTENSIBLE {
                    let ext = ptr::read_unaligned(mix_fmt as *const WaveFormatExtensible);
                    let sub_format = ext.sub_format;
                    sub_format == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT
                } else {
                    false
                };

                let Some(format) = input_format_from_wave(
                    format_tag,
                    channels,
                    samples_per_sec,
                    bits_per_sample,
                    is_float_ext,
                ) else {
                    CoTaskMemFree(mix_fmt as *mut c_void);
                    com_release(audio_client);
                    let _ = init_tx.send(Err("Неподдерживаемый формат потока WASAPI.".into()));
                    return;
                };

                let initialize: extern "system" fn(
                    *mut c_void,
                    u32,
                    u32,
                    i64,
                    i64,
                    *const WaveFormatEx,
                    *const Guid,
                ) -> HResult = std::mem::transmute(vtable_entry(audio_client, 3));
                let hr = initialize(
                    audio_client,
                    AUDCLNT_SHAREMODE_SHARED,
                    stream_flags,
                    1_000_000,
                    0,
                    mix_fmt,
                    ptr::null(),
                );
                CoTaskMemFree(mix_fmt as *mut c_void);
                if hr < 0 {
                    com_release(audio_client);
                    let _ = init_tx.send(Err("Не удалось инициализировать WASAPI-поток.".into()));
                    return;
                }

                let get_service: extern "system" fn(
                    *mut c_void,
                    *const Guid,
                    *mut *mut c_void,
                ) -> HResult = std::mem::transmute(vtable_entry(audio_client, 14));
                let mut capture_client: *mut c_void = ptr::null_mut();
                let hr = get_service(audio_client, &IID_IAUDIO_CAPTURE_CLIENT, &mut capture_client);
                if hr < 0 || capture_client.is_null() {
                    com_release(audio_client);
                    let _ = init_tx.send(Err("Не удалось получить IAudioCaptureClient.".into()));
                    return;
                }

                let start: extern "system" fn(*mut c_void) -> HResult =
                    std::mem::transmute(vtable_entry(audio_client, 10));
                if start(audio_client) < 0 {
                    com_release(capture_client);
                    com_release(audio_client);
                    let _ = init_tx.send(Err("Не удалось запустить WASAPI-захват.".into()));
                    return;
                }

                if init_tx.send(Ok((format, resolved_id))).is_err() {
                    let stop_fn: extern "system" fn(*mut c_void) -> HResult =
                        std::mem::transmute(vtable_entry(audio_client, 11));
                    let _ = stop_fn(audio_client);
                    com_release(capture_client);
                    com_release(audio_client);
                    return;
                }

                let next_packet_size: extern "system" fn(*mut c_void, *mut u32) -> HResult =
                    std::mem::transmute(vtable_entry(capture_client, 5));
                let get_buffer: extern "system" fn(
                    *mut c_void,
                    *mut *const u8,
                    *mut u32,
                    *mut u32,
                    *mut u64,
                    *mut u64,
                ) -> HResult = std::mem::transmute(vtable_entry(capture_client, 3));
                let release_buffer: extern "system" fn(*mut c_void, u32) -> HResult =
                    std::mem::transmute(vtable_entry(capture_client, 4));

                while !stop.load(Ordering::Acquire) {
                    let mut packet_frames = 0u32;
                    let hr = next_packet_size(capture_client, &mut packet_frames);
                    if hr == AUDCLNT_E_DEVICE_INVALIDATED {
                        let _ = tx.try_send(WasapiEvent::Error("Устройство WASAPI отключено.".into()));
                        break;
                    }
                    if hr < 0 {
                        let _ = tx.try_send(WasapiEvent::Error("Ошибка чтения WASAPI-буфера.".into()));
                        break;
                    }
                    if packet_frames == 0 {
                        thread::sleep(Duration::from_millis(10));
                        let _ = tx.try_send(WasapiEvent::Suspended);
                        continue;
                    }

                    let mut data_ptr: *const u8 = ptr::null();
                    let mut frames_avail = 0u32;
                    let mut flags = 0u32;
                    let hr = get_buffer(
                        capture_client,
                        &mut data_ptr,
                        &mut frames_avail,
                        &mut flags,
                        ptr::null_mut(),
                        ptr::null_mut(),
                    );
                    if hr == AUDCLNT_S_BUFFER_EMPTY {
                        thread::sleep(Duration::from_millis(10));
                        let _ = tx.try_send(WasapiEvent::Suspended);
                        continue;
                    }
                    if hr == AUDCLNT_E_DEVICE_INVALIDATED {
                        let _ = tx.try_send(WasapiEvent::Error("Устройство WASAPI отключено.".into()));
                        break;
                    }
                    if hr < 0 {
                        let _ = tx.try_send(WasapiEvent::Error("Ошибка получения буфера WASAPI.".into()));
                        break;
                    }

                    // Copy the FULL WASAPI packet (never truncate at caller buffer size).
                    let byte_count = (frames_avail as usize).saturating_mul(format.bytes_per_frame());
                    let event = if (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || data_ptr.is_null() {
                        WasapiEvent::Silence(byte_count)
                    } else {
                        let slice = std::slice::from_raw_parts(data_ptr, byte_count);
                        WasapiEvent::Data(slice.to_vec())
                    };
                    let _ = release_buffer(capture_client, frames_avail);
                    if tx.try_send(event).is_err() && stop.load(Ordering::Acquire) {
                        break;
                    }
                }

                let stop_fn: extern "system" fn(*mut c_void) -> HResult =
                    std::mem::transmute(vtable_entry(audio_client, 11));
                let _ = stop_fn(audio_client);
                com_release(capture_client);
                com_release(audio_client);
            }
        }

        fn drain_pending(&mut self, buf: &mut [u8]) -> Option<CaptureRead> {
            let remaining = self.pending.len().saturating_sub(self.pending_offset);
            if remaining == 0 {
                return None;
            }
            let n = remaining.min(buf.len());
            buf[..n].copy_from_slice(&self.pending[self.pending_offset..self.pending_offset + n]);
            self.pending_offset += n;
            if self.pending_offset >= self.pending.len() {
                self.pending.clear();
                self.pending_offset = 0;
            }
            Some(if self.pending_is_silence {
                CaptureRead::Silence(n)
            } else {
                CaptureRead::Data(n)
            })
        }
    }

    impl CaptureStream for WasapiCaptureStream {
        fn format(&self) -> InputFormat {
            self.format
        }

        fn resolved_device_id(&self) -> &str {
            &self.resolved_id
        }

        fn read_chunk(&mut self, buf: &mut [u8], stop: &AtomicBool) -> CaptureRead {
            if stop.load(Ordering::Acquire) {
                return CaptureRead::Eof;
            }
            if let Some(read) = self.drain_pending(buf) {
                return read;
            }
            match self.rx.recv_timeout(Duration::from_millis(50)) {
                Ok(WasapiEvent::Data(packet)) => {
                    if packet.len() <= buf.len() {
                        let n = packet.len();
                        buf[..n].copy_from_slice(&packet);
                        CaptureRead::Data(n)
                    } else {
                        self.pending = packet;
                        self.pending_offset = 0;
                        self.pending_is_silence = false;
                        self.drain_pending(buf).unwrap_or(CaptureRead::Suspended)
                    }
                }
                Ok(WasapiEvent::Silence(len)) => {
                    if len <= buf.len() {
                        buf[..len].fill(0);
                        CaptureRead::Silence(len)
                    } else {
                        self.pending = vec![0u8; len];
                        self.pending_offset = 0;
                        self.pending_is_silence = true;
                        self.drain_pending(buf).unwrap_or(CaptureRead::Suspended)
                    }
                }
                Ok(WasapiEvent::Suspended) => CaptureRead::Suspended,
                Ok(WasapiEvent::Error(err)) => CaptureRead::Error(err),
                Err(mpsc::RecvTimeoutError::Timeout) => CaptureRead::Suspended,
                Err(mpsc::RecvTimeoutError::Disconnected) => CaptureRead::Eof,
            }
        }

        fn stop(&mut self) {
            self.stop_flag.store(true, Ordering::Release);
            if let Some(handle) = self.worker.take() {
                let _ = handle.join();
            }
        }
    }

    impl Drop for WasapiCaptureStream {
        fn drop(&mut self) {
            self.stop();
        }
    }

    impl AudioBackend for WindowsBackend {
        fn kind(&self) -> AudioBackendKind {
            AudioBackendKind::Wasapi
        }

        fn list_devices(&self) -> Result<AudioDeviceList, String> {
            let microphone = Self::enumerate_flow(E_CAPTURE)?;
            let system = Self::enumerate_flow(E_RENDER)?;
            Ok(AudioDeviceList {
                microphone,
                system,
                backend: AudioBackendKind::Wasapi,
            })
        }

        fn open_capture(
            &self,
            track: AudioTrack,
            device_id: &str,
        ) -> Result<Box<dyn CaptureStream>, String> {
            Ok(Box::new(WasapiCaptureStream::open(track, device_id)?))
        }

        fn start_hotplug_watcher(
            &self,
            on_change: Box<dyn Fn() + Send + Sync>,
        ) -> Option<HotplugHandle> {
            let stop = Arc::new(AtomicBool::new(false));
            let stop_flag = stop.clone();
            let handle = thread::Builder::new()
                .name("replika-wasapi-hotplug".into())
                .spawn(move || {
                    let mut last_sig = String::new();
                    while !stop_flag.load(Ordering::Acquire) {
                        for _ in 0..20 {
                            if stop_flag.load(Ordering::Acquire) {
                                return;
                            }
                            thread::sleep(Duration::from_millis(100));
                        }
                        if let Ok(list) = WindowsBackend::new().list_devices() {
                            let sig = format!(
                                "{:?}|{:?}",
                                list.microphone.iter().map(|d| (&d.id, d.is_default)).collect::<Vec<_>>(),
                                list.system.iter().map(|d| (&d.id, d.is_default)).collect::<Vec<_>>(),
                            );
                            if !last_sig.is_empty() && sig != last_sig {
                                on_change();
                            }
                            last_sig = sig;
                        }
                    }
                })
                .ok()?;
            Some(HotplugHandle::from_thread(stop, handle))
        }
    }
}

#[cfg(target_os = "windows")]
pub use imp::WindowsBackend;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wave_format_abi_layout_matches_win32_mmreg() {
        assert_eq!(std::mem::size_of::<WaveFormatEx>(), 18);
        assert_eq!(std::mem::size_of::<WaveFormatExtensible>(), 40);
        assert_eq!(std::mem::offset_of!(WaveFormatExtensible, sub_format), 24);
    }

    #[test]
    fn maps_wasapi_wave_formats_correctly() {
        assert_eq!(
            input_format_from_wave(WAVE_FORMAT_PCM, 2, 48_000, 16, false),
            Some(InputFormat::PCM_48K_STEREO)
        );
        assert_eq!(
            input_format_from_wave(WAVE_FORMAT_IEEE_FLOAT, 2, 48_000, 32, false),
            Some(InputFormat {
                sample_rate: 48_000,
                channels: 2,
                sample_format: SampleFormat::F32Le,
            })
        );
        assert_eq!(
            input_format_from_wave(WAVE_FORMAT_EXTENSIBLE, 2, 44_100, 32, true),
            Some(InputFormat {
                sample_rate: 44_100,
                channels: 2,
                sample_format: SampleFormat::F32Le,
            })
        );
        assert_eq!(input_format_from_wave(WAVE_FORMAT_PCM, 0, 48_000, 16, false), None);
    }
}
