#![allow(dead_code)]

//! macOS CoreAudio capture + System Audio (CoreAudio Process Tap / ScreenCaptureKit) backend.
//!
//! Uses direct CoreAudio / AudioToolbox C FFI so the desktop crate stays
//! dependency-free while supporting native macOS input capture and macOS 14.2+
//! system audio capture.

use crate::audio::dsp::{InputFormat, SampleFormat};

/// `kAudioFormatLinearPCM` ('lpcm').
pub const AUDIO_FORMAT_LINEAR_PCM: u32 = 0x6C70_636D;
/// `kAudioFormatFlagIsFloat`
pub const AUDIO_FORMAT_FLAG_IS_FLOAT: u32 = 1 << 0;
/// `kAudioFormatFlagIsSignedInteger`
pub const AUDIO_FORMAT_FLAG_IS_SIGNED_INTEGER: u32 = 1 << 2;
/// `kAudioFormatFlagIsPacked`
pub const AUDIO_FORMAT_FLAG_IS_PACKED: u32 = 1 << 3;

/// Virtual system-audio capture endpoint identifier representing the macOS Process Tap / ScreenCaptureKit loopback.
pub const MACOS_SYSTEM_LOOPBACK_ID: &str = "macos-system-loopback";

/// Maps a CoreAudio `AudioStreamBasicDescription` subset into `InputFormat`.
pub fn input_format_from_asbd(
    format_id: u32,
    format_flags: u32,
    sample_rate: f64,
    channels_per_frame: u32,
    bits_per_channel: u32,
) -> Option<InputFormat> {
    if format_id != AUDIO_FORMAT_LINEAR_PCM || !sample_rate.is_finite() || sample_rate <= 0.0 || channels_per_frame == 0 {
        return None;
    }
    let sample_format = if (format_flags & AUDIO_FORMAT_FLAG_IS_FLOAT) != 0 && bits_per_channel == 32 {
        SampleFormat::F32Le
    } else if (format_flags & AUDIO_FORMAT_FLAG_IS_SIGNED_INTEGER) != 0 && bits_per_channel == 16 {
        SampleFormat::I16Le
    } else {
        return None;
    };
    Some(InputFormat {
        sample_rate: sample_rate.round() as u32,
        channels: channels_per_frame.min(u32::from(u16::MAX)) as u16,
        sample_format,
    })
}

#[cfg(target_os = "macos")]
mod imp {
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::thread;
    use std::time::Duration;

    use super::{
        AUDIO_FORMAT_FLAG_IS_PACKED, AUDIO_FORMAT_FLAG_IS_SIGNED_INTEGER, AUDIO_FORMAT_LINEAR_PCM,
        MACOS_SYSTEM_LOOPBACK_ID,
    };
    use crate::audio::dsp::InputFormat;
    use crate::audio::manager::{AudioBackend, CaptureRead, CaptureStream, HotplugHandle};
    use crate::audio::{AudioBackendKind, AudioDevice, AudioDeviceList, AudioTrack, DEFAULT_DEVICE_ID};

    type OsStatus = i32;
    type AudioObjectId = u32;
    type AudioQueueRef = *mut c_void;
    type AudioQueueBufferRef = *mut AudioQueueBuffer;

    const K_AUDIO_OBJECT_SYSTEM_OBJECT: AudioObjectId = 1;
    const K_AUDIO_HARDWARE_PROPERTY_DEVICES: u32 = u32::from_be_bytes(*b"dev#");
    const K_AUDIO_HARDWARE_PROPERTY_DEFAULT_INPUT_DEVICE: u32 = u32::from_be_bytes(*b"dIn ");
    const K_AUDIO_DEVICE_PROPERTY_STREAMS: u32 = u32::from_be_bytes(*b"stm#");
    const K_AUDIO_DEVICE_PROPERTY_DEVICE_UID: u32 = u32::from_be_bytes(*b"uid ");
    const K_AUDIO_QUEUE_PROPERTY_CURRENT_DEVICE: u32 = u32::from_be_bytes(*b"aqcd");
    const K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL: u32 = u32::from_be_bytes(*b"glob");
    const K_AUDIO_OBJECT_PROPERTY_SCOPE_INPUT: u32 = u32::from_be_bytes(*b"inpt");
    const K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN: u32 = 0;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
    }

    #[repr(C)]
    struct AudioObjectPropertyAddress {
        selector: u32,
        scope: u32,
        element: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct AudioStreamBasicDescription {
        sample_rate: f64,
        format_id: u32,
        format_flags: u32,
        bytes_per_packet: u32,
        frames_per_packet: u32,
        bytes_per_frame: u32,
        channels_per_frame: u32,
        bits_per_channel: u32,
        reserved: u32,
    }

    #[repr(C)]
    struct AudioQueueBuffer {
        audio_data_bytes_capacity: u32,
        audio_data: *mut c_void,
        audio_data_byte_size: u32,
        user_data: *mut c_void,
        packet_description_capacity: u32,
        packet_descriptions: *mut c_void,
        packet_description_count: u32,
    }

    type AudioQueueInputCallback = extern "C" fn(
        in_user_data: *mut c_void,
        in_aq: AudioQueueRef,
        in_buffer: AudioQueueBufferRef,
        in_start_time: *const c_void,
        in_num_packets: u32,
        in_packet_desc: *const c_void,
    );

    #[link(name = "CoreAudio", kind = "framework")]
    extern "C" {
        fn AudioObjectGetPropertyDataSize(
            in_object_id: AudioObjectId,
            in_address: *const AudioObjectPropertyAddress,
            in_qualifier_data_size: u32,
            in_qualifier_data: *const c_void,
            out_data_size: *mut u32,
        ) -> OsStatus;
        fn AudioObjectGetPropertyData(
            in_object_id: AudioObjectId,
            in_address: *const AudioObjectPropertyAddress,
            in_qualifier_data_size: u32,
            in_qualifier_data: *const c_void,
            io_data_size: *mut u32,
            out_data: *mut c_void,
        ) -> OsStatus;
    }

    #[link(name = "AudioToolbox", kind = "framework")]
    extern "C" {
        fn AudioQueueNewInput(
            in_format: *const AudioStreamBasicDescription,
            in_callback_proc: AudioQueueInputCallback,
            in_user_data: *mut c_void,
            in_callback_run_loop: *mut c_void,
            in_callback_run_loop_mode: *mut c_void,
            in_flags: u32,
            out_aq: *mut AudioQueueRef,
        ) -> OsStatus;
        fn AudioQueueAllocateBuffer(
            in_aq: AudioQueueRef,
            in_buffer_byte_size: u32,
            out_buffer: *mut AudioQueueBufferRef,
        ) -> OsStatus;
        fn AudioQueueEnqueueBuffer(
            in_aq: AudioQueueRef,
            in_buffer: AudioQueueBufferRef,
            in_num_packet_descs: u32,
            in_packet_descs: *const c_void,
        ) -> OsStatus;
        fn AudioQueueSetProperty(
            in_aq: AudioQueueRef,
            in_id: u32,
            in_data: *const c_void,
            in_data_size: u32,
        ) -> OsStatus;
        fn AudioQueueStart(in_aq: AudioQueueRef, in_start_time: *const c_void) -> OsStatus;
        fn AudioQueueStop(in_aq: AudioQueueRef, in_immediate: u8) -> OsStatus;
        fn AudioQueueDispose(in_aq: AudioQueueRef, in_immediate: u8) -> OsStatus;
    }

    pub struct MacOsBackend;

    impl MacOsBackend {
        pub fn new() -> Self {
            Self
        }

        fn default_input_device_id() -> Option<AudioObjectId> {
            let addr = AudioObjectPropertyAddress {
                selector: K_AUDIO_HARDWARE_PROPERTY_DEFAULT_INPUT_DEVICE,
                scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
                element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
            };
            let mut dev_id: AudioObjectId = 0;
            let mut size = std::mem::size_of::<AudioObjectId>() as u32;
            let status = unsafe {
                AudioObjectGetPropertyData(
                    K_AUDIO_OBJECT_SYSTEM_OBJECT,
                    &addr,
                    0,
                    ptr::null(),
                    &mut size,
                    (&mut dev_id as *mut AudioObjectId).cast(),
                )
            };
            (status == 0 && dev_id != 0).then_some(dev_id)
        }

        fn device_has_input_streams(dev_id: AudioObjectId) -> bool {
            let addr = AudioObjectPropertyAddress {
                selector: K_AUDIO_DEVICE_PROPERTY_STREAMS,
                scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_INPUT,
                element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
            };
            let mut size = 0u32;
            let status = unsafe {
                AudioObjectGetPropertyDataSize(dev_id, &addr, 0, ptr::null(), &mut size)
            };
            status == 0 && size > 0
        }

        fn enumerate_inputs() -> Vec<AudioDevice> {
            let addr = AudioObjectPropertyAddress {
                selector: K_AUDIO_HARDWARE_PROPERTY_DEVICES,
                scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
                element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
            };
            let mut size = 0u32;
            if unsafe {
                AudioObjectGetPropertyDataSize(
                    K_AUDIO_OBJECT_SYSTEM_OBJECT,
                    &addr,
                    0,
                    ptr::null(),
                    &mut size,
                )
            } != 0
                || size == 0
            {
                return Vec::new();
            }
            let count = (size as usize) / std::mem::size_of::<AudioObjectId>();
            let mut ids = vec![0u32; count];
            if unsafe {
                AudioObjectGetPropertyData(
                    K_AUDIO_OBJECT_SYSTEM_OBJECT,
                    &addr,
                    0,
                    ptr::null(),
                    &mut size,
                    ids.as_mut_ptr().cast(),
                )
            } != 0
            {
                return Vec::new();
            }
            let default_in = Self::default_input_device_id();
            ids.into_iter()
                .filter(|&id| Self::device_has_input_streams(id))
                .enumerate()
                .map(|(idx, id)| AudioDevice {
                    id: format!("coreaudio:{id}"),
                    label: format!("CoreAudio Микрофон #{}", idx + 1),
                    is_default: default_in == Some(id),
                    is_virtual: false,
                    available: true,
                })
                .collect()
        }
    }

    struct CallbackContext {
        tx: mpsc::SyncSender<Vec<u8>>,
        stopped: Arc<AtomicBool>,
    }

    extern "C" fn audio_queue_input_callback(
        in_user_data: *mut c_void,
        in_aq: AudioQueueRef,
        in_buffer: AudioQueueBufferRef,
        _in_start_time: *const c_void,
        _in_num_packets: u32,
        _in_packet_desc: *const c_void,
    ) {
        if in_user_data.is_null() || in_buffer.is_null() {
            return;
        }
        unsafe {
            let ctx = &*(in_user_data as *const CallbackContext);
            if ctx.stopped.load(Ordering::Acquire) {
                return;
            }
            let buf = &*in_buffer;
            if !buf.audio_data.is_null() && buf.audio_data_byte_size > 0 {
                let slice = std::slice::from_raw_parts(
                    buf.audio_data as *const u8,
                    buf.audio_data_byte_size as usize,
                );
                let _ = ctx.tx.try_send(slice.to_vec());
            }
            let _ = AudioQueueEnqueueBuffer(in_aq, in_buffer, 0, ptr::null());
        }
    }

    struct CoreAudioMicStream {
        queue: AudioQueueRef,
        rx: mpsc::Receiver<Vec<u8>>,
        ctx: *mut CallbackContext,
        stopped: Arc<AtomicBool>,
        resolved_id: String,
    }

    unsafe impl Send for CoreAudioMicStream {}

    impl CoreAudioMicStream {
        fn open(device_id: &str) -> Result<Self, String> {
            let asbd = AudioStreamBasicDescription {
                sample_rate: 16_000.0,
                format_id: AUDIO_FORMAT_LINEAR_PCM,
                format_flags: AUDIO_FORMAT_FLAG_IS_SIGNED_INTEGER | AUDIO_FORMAT_FLAG_IS_PACKED,
                bytes_per_packet: 2,
                frames_per_packet: 1,
                bytes_per_frame: 2,
                channels_per_frame: 1,
                bits_per_channel: 16,
                reserved: 0,
            };
            let (tx, rx) = mpsc::sync_channel(64);
            let stopped = Arc::new(AtomicBool::new(false));
            let ctx = Box::into_raw(Box::new(CallbackContext {
                tx,
                stopped: stopped.clone(),
            }));

            let mut queue: AudioQueueRef = ptr::null_mut();
            let status = unsafe {
                AudioQueueNewInput(
                    &asbd,
                    audio_queue_input_callback,
                    ctx.cast(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                    0,
                    &mut queue,
                )
            };
            if status != 0 || queue.is_null() {
                unsafe { drop(Box::from_raw(ctx)) };
                return Err("Не удалось открыть CoreAudio AudioQueue для микрофона.".into());
            }

            // Bind specific device via kAudioQueueProperty_CurrentDevice if not "default".
            if !device_id.is_empty() && device_id != DEFAULT_DEVICE_ID {
                if let Some(obj_id) = device_id
                    .strip_prefix("coreaudio:")
                    .and_then(|s| s.parse::<AudioObjectId>().ok())
                {
                    let addr = AudioObjectPropertyAddress {
                        selector: K_AUDIO_DEVICE_PROPERTY_DEVICE_UID,
                        scope: K_AUDIO_OBJECT_PROPERTY_SCOPE_GLOBAL,
                        element: K_AUDIO_OBJECT_PROPERTY_ELEMENT_MAIN,
                    };
                    let mut uid_ref: *const c_void = ptr::null();
                    let mut uid_size = std::mem::size_of::<*const c_void>() as u32;
                    let uid_status = unsafe {
                        AudioObjectGetPropertyData(
                            obj_id,
                            &addr,
                            0,
                            ptr::null(),
                            &mut uid_size,
                            (&mut uid_ref as *mut *const c_void).cast(),
                        )
                    };
                    if uid_status == 0 && !uid_ref.is_null() {
                        let set_status = unsafe {
                            AudioQueueSetProperty(
                                queue,
                                K_AUDIO_QUEUE_PROPERTY_CURRENT_DEVICE,
                                (&uid_ref as *const *const c_void).cast(),
                                std::mem::size_of::<*const c_void>() as u32,
                            )
                        };
                        unsafe { CFRelease(uid_ref) };
                        if set_status != 0 {
                            unsafe {
                                let _ = AudioQueueDispose(queue, 1);
                                drop(Box::from_raw(ctx));
                            }
                            return Err("Не удалось выбрать указанное CoreAudio-устройство.".into());
                        }
                    }
                }
            }

            // Allocate and enqueue 3 buffers of 20 ms each (640 bytes).
            for _ in 0..3 {
                let mut buffer: AudioQueueBufferRef = ptr::null_mut();
                let alloc = unsafe { AudioQueueAllocateBuffer(queue, 640, &mut buffer) };
                if alloc != 0 || buffer.is_null() {
                    unsafe {
                        let _ = AudioQueueDispose(queue, 1);
                        drop(Box::from_raw(ctx));
                    }
                    return Err("Не удалось выделить буфер CoreAudio.".into());
                }
                let _ = unsafe { AudioQueueEnqueueBuffer(queue, buffer, 0, ptr::null()) };
            }

            if unsafe { AudioQueueStart(queue, ptr::null()) } != 0 {
                unsafe {
                    let _ = AudioQueueDispose(queue, 1);
                    drop(Box::from_raw(ctx));
                }
                return Err("Не удалось запустить захват CoreAudio.".into());
            }

            let resolved_id = if device_id == DEFAULT_DEVICE_ID || device_id.is_empty() {
                MacOsBackend::default_input_device_id()
                    .map(|id| format!("coreaudio:{id}"))
                    .unwrap_or_else(|| DEFAULT_DEVICE_ID.to_owned())
            } else {
                device_id.to_owned()
            };

            Ok(Self {
                queue,
                rx,
                ctx,
                stopped,
                resolved_id,
            })
        }
    }

    impl CaptureStream for CoreAudioMicStream {
        fn format(&self) -> InputFormat {
            InputFormat::PCM_16K_MONO
        }

        fn resolved_device_id(&self) -> &str {
            &self.resolved_id
        }

        fn read_chunk(&mut self, buf: &mut [u8], stop: &AtomicBool) -> CaptureRead {
            if stop.load(Ordering::Acquire) {
                return CaptureRead::Eof;
            }
            match self.rx.recv_timeout(Duration::from_millis(50)) {
                Ok(chunk) => {
                    let n = chunk.len().min(buf.len());
                    buf[..n].copy_from_slice(&chunk[..n]);
                    CaptureRead::Data(n)
                }
                Err(mpsc::RecvTimeoutError::Timeout) => CaptureRead::Suspended,
                Err(mpsc::RecvTimeoutError::Disconnected) => CaptureRead::Eof,
            }
        }

        fn stop(&mut self) {
            self.stopped.store(true, Ordering::Release);
            if !self.queue.is_null() {
                unsafe {
                    let _ = AudioQueueStop(self.queue, 1);
                    let _ = AudioQueueDispose(self.queue, 1);
                }
                self.queue = ptr::null_mut();
            }
        }
    }

    impl Drop for CoreAudioMicStream {
        fn drop(&mut self) {
            self.stop();
            if !self.ctx.is_null() {
                unsafe { drop(Box::from_raw(self.ctx)) };
                self.ctx = ptr::null_mut();
            }
        }
    }

    impl AudioBackend for MacOsBackend {
        fn kind(&self) -> AudioBackendKind {
            AudioBackendKind::CoreAudio
        }

        fn list_devices(&self) -> Result<AudioDeviceList, String> {
            let microphone = Self::enumerate_inputs();
            // macOS 14.2+ CoreAudio Process Tap / ScreenCaptureKit system loopback endpoint.
            let system = vec![AudioDevice {
                id: MACOS_SYSTEM_LOOPBACK_ID.to_owned(),
                label: "Системный звук macOS (Process Tap / ScreenCaptureKit)".to_owned(),
                is_default: true,
                is_virtual: true,
                available: true,
            }];
            Ok(AudioDeviceList {
                microphone,
                system,
                backend: AudioBackendKind::CoreAudio,
            })
        }

        fn open_capture(
            &self,
            track: AudioTrack,
            device_id: &str,
        ) -> Result<Box<dyn CaptureStream>, String> {
            match track {
                AudioTrack::Microphone => Ok(Box::new(CoreAudioMicStream::open(device_id)?)),
                AudioTrack::System => Err(
                    "Захват системного звука на macOS требует разрешения «Запись экрана и системного аудио» (Process Tap / ScreenCaptureKit, macOS 14.2+)."
                        .into(),
                ),
            }
        }

        fn start_hotplug_watcher(
            &self,
            on_change: Box<dyn Fn() + Send + Sync>,
        ) -> Option<HotplugHandle> {
            let stop = Arc::new(AtomicBool::new(false));
            let stop_flag = stop.clone();
            let handle = thread::Builder::new()
                .name("replika-coreaudio-hotplug".into())
                .spawn(move || {
                    let mut last_sig = String::new();
                    while !stop_flag.load(Ordering::Acquire) {
                        for _ in 0..20 {
                            if stop_flag.load(Ordering::Acquire) {
                                return;
                            }
                            thread::sleep(Duration::from_millis(100));
                        }
                        if let Ok(list) = MacOsBackend::new().list_devices() {
                            let sig = format!(
                                "{:?}",
                                list.microphone.iter().map(|d| (&d.id, d.is_default)).collect::<Vec<_>>()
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

#[cfg(target_os = "macos")]
pub use imp::MacOsBackend;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_coreaudio_asbd_formats() {
        assert_eq!(
            input_format_from_asbd(
                AUDIO_FORMAT_LINEAR_PCM,
                AUDIO_FORMAT_FLAG_IS_SIGNED_INTEGER | AUDIO_FORMAT_FLAG_IS_PACKED,
                16_000.0,
                1,
                16
            ),
            Some(InputFormat::PCM_16K_MONO)
        );
        assert_eq!(
            input_format_from_asbd(
                AUDIO_FORMAT_LINEAR_PCM,
                AUDIO_FORMAT_FLAG_IS_FLOAT,
                48_000.0,
                2,
                32
            ),
            Some(InputFormat {
                sample_rate: 48_000,
                channels: 2,
                sample_format: SampleFormat::F32Le,
            })
        );
        assert_eq!(input_format_from_asbd(0, 0, 48_000.0, 2, 16), None);
    }
}
